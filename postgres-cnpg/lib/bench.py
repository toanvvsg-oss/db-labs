#!/usr/bin/env python3
"""Unified benchmark, chaos-writer, Kafka/Redpanda COPY, and S3 helper for db-labs."""

from __future__ import annotations

import argparse
import concurrent.futures
import hashlib
import io
import json
import os
import re
import sys
import threading
import time
from dataclasses import dataclass
from typing import Callable

IDENT_RE = re.compile(r"^[a-zA-Z_][a-zA-Z0-9_]*$")


def validate_ident(name: str) -> str:
    """Validate SQL identifier to prevent unsafe string interpolation."""
    if not IDENT_RE.match(name):
        raise ValueError(f"Invalid SQL identifier: {name!r}")
    return name


@dataclass(frozen=True)
class DbTarget:
    """Connection parameters for a PostgreSQL or CockroachDB endpoint."""

    host: str
    port: int
    dbname: str
    user: str
    password: str
    sslmode: str = "prefer"

    def connect(self, timeout: int = 3):
        import psycopg2

        kwargs = {
            "host": self.host,
            "port": self.port,
            "dbname": self.dbname,
            "user": self.user,
            "connect_timeout": timeout,
            "sslmode": self.sslmode,
        }
        if self.password:
            kwargs["password"] = self.password
        return psycopg2.connect(**kwargs)


def parse_targets(specs: list[str], default_sslmode: str = "prefer") -> list[DbTarget]:
    """Parse target specs of the form 'host:port:dbname:user:env_var_or_empty'."""
    targets: list[DbTarget] = []
    for raw in specs:
        parts = raw.split(":", 4)
        if len(parts) != 5:
            raise ValueError(f"Target spec must be host:port:dbname:user:pw_env, got {raw!r}")
        host, port_s, dbname, user, pw_env = parts
        password = os.environ.get(pw_env, "") if pw_env else ""
        targets.append(
            DbTarget(
                host=host,
                port=int(port_s),
                dbname=dbname,
                user=user,
                password=password,
                sslmode=default_sslmode,
            )
        )
    return targets


def ensure_orders_table(target: DbTarget, table: str, truncate: bool = True) -> None:
    """Create the standard checksummed orders benchmark table on target."""
    tbl = validate_ident(table)
    conn = target.connect(timeout=5)
    conn.autocommit = True
    try:
        with conn.cursor() as cur:
            cur.execute(
                f"""
                CREATE TABLE IF NOT EXISTS {tbl} (
                    order_id BIGINT PRIMARY KEY,
                    tenant_id INT NOT NULL,
                    payload TEXT NOT NULL,
                    payload_md5 TEXT NOT NULL
                );
                """
            )
            if truncate:
                cur.execute(f"TRUNCATE TABLE {tbl};")
    finally:
        conn.close()


def cmd_throughput(args: argparse.Namespace) -> int:
    """Run N-thread 1-row ACID insert benchmark routed round-robin across targets."""
    tbl = validate_ident(args.table)
    targets = parse_targets(args.targets, default_sslmode=args.sslmode)
    for t in targets:
        ensure_orders_table(t, tbl, truncate=True)

    stop_ev = threading.Event()
    per_target = [{"ok": 0, "err": 0, "lat": []} for _ in targets]
    locks = [threading.Lock() for _ in targets]

    def worker(wid: int) -> None:
        idx = wid % len(targets)
        tgt = targets[idx]
        conn = tgt.connect(timeout=5)
        conn.autocommit = True
        cur = conn.cursor()
        seq = 0
        sql = f"INSERT INTO {tbl}(order_id, tenant_id, payload, payload_md5) VALUES (%s, %s, %s, %s)"
        try:
            while not stop_ev.is_set():
                seq += 1
                oid = wid * 1_000_000 + seq
                payload = f"t{idx}-w{wid}-s{seq}"
                digest = hashlib.md5(payload.encode("ascii")).hexdigest()
                t0 = time.perf_counter()
                try:
                    cur.execute(sql, (oid, wid, payload, digest))
                    dt_ms = (time.perf_counter() - t0) * 1000.0
                    with locks[idx]:
                        per_target[idx]["ok"] += 1
                        per_target[idx]["lat"].append(dt_ms)
                except Exception:
                    with locks[idx]:
                        per_target[idx]["err"] += 1
        finally:
            cur.close()
            conn.close()

    threads = [threading.Thread(target=worker, args=(i,)) for i in range(args.workers)]
    t_start = time.perf_counter()
    for t in threads:
        t.start()
    time.sleep(args.duration)
    stop_ev.set()
    for t in threads:
        t.join()
    elapsed = time.perf_counter() - t_start

    total_ok = sum(s["ok"] for s in per_target)
    total_err = sum(s["err"] for s in per_target)
    all_lat = [v for s in per_target for v in s["lat"]]
    avg_lat = (sum(all_lat) / len(all_lat)) if all_lat else 0.0

    summary = {
        "duration_sec": round(elapsed, 2),
        "total_ok": total_ok,
        "total_err": total_err,
        "combined_tps": round(total_ok / elapsed, 1),
        "avg_latency_ms": round(avg_lat, 2),
        "shards": [
            {"shard": i + 1, "ok": s["ok"], "err": s["err"], "tps": round(s["ok"] / elapsed, 1)}
            for i, s in enumerate(per_target)
        ],
    }
    print(json.dumps(summary))
    return 0


def cmd_chaos_writers(args: argparse.Namespace) -> int:
    """Run concurrent checksummed writers until stop_file appears; record ACKed keys."""
    tbl = validate_ident(args.table)
    targets = parse_targets(args.targets, default_sslmode=args.sslmode)
    for t in targets:
        ensure_orders_table(t, tbl, truncate=True)

    acked: list[list[tuple[int, str]]] = [[] for _ in targets]
    err_times: list[list[float]] = [[] for _ in targets]
    locks = [threading.Lock() for _ in targets]

    def worker(wid: int) -> None:
        idx = wid % len(targets)
        tgt = targets[idx]
        conn = None
        seq = 0
        sql = f"INSERT INTO {tbl}(order_id, tenant_id, payload, payload_md5) VALUES (%s, %s, %s, %s)"
        while not os.path.exists(args.stop_file):
            seq += 1
            oid = wid * 1_000_000 + seq
            payload = f"chaos-t{idx}-w{wid}-s{seq}"
            digest = hashlib.md5(payload.encode("ascii")).hexdigest()
            try:
                if conn is None or conn.closed:
                    conn = tgt.connect(timeout=2)
                    conn.autocommit = True
                with conn.cursor() as cur:
                    cur.execute(sql, (oid, wid, payload, digest))
                with locks[idx]:
                    acked[idx].append((oid, digest))
            except Exception:
                with locks[idx]:
                    err_times[idx].append(time.time())
                if conn is not None:
                    try:
                        conn.close()
                    except Exception:
                        pass
                    conn = None
                time.sleep(0.1)
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass

    threads = [threading.Thread(target=worker, args=(i,)) for i in range(args.workers)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()

    for idx in range(len(targets)):
        out_file = f"{args.acked_prefix}_{idx + 1}.txt"
        with open(out_file, "w", encoding="utf-8") as fh:
            for oid, digest in sorted(acked[idx]):
                fh.write(f"{oid}|{digest}\n")

    summary = {
        "shards": [
            {
                "shard": i + 1,
                "acked": len(acked[i]),
                "err": len(err_times[i]),
                "err_window_sec": round(max(err_times[i]) - min(err_times[i]), 2)
                if len(err_times[i]) >= 2
                else 0.0,
            }
            for i in range(len(targets))
        ]
    }
    with open(args.summary_file, "w", encoding="utf-8") as fh:
        json.dump(summary, fh)
    print(json.dumps(summary))
    return 0


def cmd_dump_keys(args: argparse.Namespace) -> int:
    """Dump sorted 'order_id|payload_md5' keys and check MD5 corruption on a target."""
    tbl = validate_ident(args.table)
    target = parse_targets([args.target], default_sslmode=args.sslmode)[0]
    conn = target.connect(timeout=5)
    try:
        with conn.cursor() as cur:
            cur.execute(f"SELECT order_id || '|' || payload_md5 FROM {tbl} ORDER BY order_id;")
            with open(args.out, "w", encoding="utf-8") as fh:
                for (row,) in cur:
                    fh.write(f"{row}\n")
            cur.execute(f"SELECT count(*) FROM {tbl} WHERE payload_md5 <> md5(payload);")
            bad_md5 = cur.fetchone()[0]
    finally:
        conn.close()
    print(f"BAD_MD5={bad_md5}")
    return 0 if bad_md5 == 0 else 1


def cmd_single_insert(args: argparse.Namespace) -> int:
    """Baseline single-row ACID INSERT benchmark for Lab 3."""
    tbl = validate_ident(args.table)
    target = DbTarget(
        host=os.environ["PGHOST"],
        port=int(os.environ.get("PGPORT", "5432")),
        dbname=os.environ["PGDATABASE"],
        user=os.environ["PGUSER"],
        password=os.environ["PGPASSWORD"],
    )
    payload = "p" * args.payload_bytes
    per_worker = args.rows // args.workers

    def worker(wid: int) -> None:
        conn = target.connect(timeout=5)
        conn.autocommit = True
        cur = conn.cursor()
        base = wid * per_worker
        try:
            for i in range(1, per_worker + 1):
                cur.execute(
                    f"INSERT INTO {tbl} (event_id, tenant_id, payload) VALUES (%s, %s, %s)",
                    (base + i, i % 64, payload),
                )
        finally:
            cur.close()
            conn.close()

    t0 = time.perf_counter()
    with concurrent.futures.ThreadPoolExecutor(max_workers=args.workers) as pool:
        list(pool.map(worker, range(args.workers)))
    dt = time.perf_counter() - t0
    total = per_worker * args.workers
    print(json.dumps({"rows": total, "seconds": round(dt, 3), "rows_per_sec": round(total / dt, 1)}))
    return 0


def cmd_redpanda_produce(args: argparse.Namespace) -> int:
    """Produce N synthetic events into Redpanda/Kafka."""
    from kafka import KafkaProducer

    producer = KafkaProducer(
        bootstrap_servers=args.bootstrap,
        linger_ms=10,
        batch_size=65536,
    )
    payload = "e" * args.payload_bytes
    t0 = time.perf_counter()
    for eid in range(1, args.events + 1):
        tid = eid % 64
        msg = f"{eid}\t{tid}\t{payload}".encode("ascii")
        producer.send(args.topic, key=str(tid).encode("ascii"), value=msg)
    producer.flush()
    dt = time.perf_counter() - t0
    producer.close()
    print(json.dumps({"events": args.events, "seconds": round(dt, 3), "events_per_sec": round(args.events / dt, 1)}))
    return 0


def cmd_redpanda_copy(args: argparse.Namespace) -> int:
    """Consume N events from Redpanda and load via PostgreSQL COPY in micro-batches."""
    from kafka import KafkaConsumer

    tbl = validate_ident(args.table)
    target = DbTarget(
        host=os.environ["PGHOST"],
        port=int(os.environ.get("PGPORT", "5432")),
        dbname=os.environ["PGDATABASE"],
        user=os.environ["PGUSER"],
        password=os.environ["PGPASSWORD"],
    )
    consumer = KafkaConsumer(
        args.topic,
        bootstrap_servers=args.bootstrap,
        auto_offset_reset="earliest",
        enable_auto_commit=False,
        group_id=f"pg-copy-bench-{int(time.time())}",
        consumer_timeout_ms=5000,
    )
    conn = target.connect(timeout=5)
    cur = conn.cursor()

    def flush_batch(buf: io.StringIO) -> float:
        buf.seek(0)
        tb0 = time.perf_counter()
        cur.copy_expert(f"COPY {tbl} (event_id, tenant_id, payload) FROM STDIN", buf)
        conn.commit()
        return time.perf_counter() - tb0

    buf = io.StringIO()
    batch_rows = 0
    total_rows = 0
    batches = 0
    db_copy_sec = 0.0
    t_total0 = time.perf_counter()

    try:
        for msg in consumer:
            buf.write(msg.value.decode("ascii"))
            buf.write("\n")
            batch_rows += 1
            total_rows += 1
            if batch_rows >= args.batch_size:
                db_copy_sec += flush_batch(buf)
                batches += 1
                buf = io.StringIO()
                batch_rows = 0
            if total_rows >= args.events:
                break
        if batch_rows > 0:
            db_copy_sec += flush_batch(buf)
            batches += 1
    finally:
        cur.close()
        conn.close()
        consumer.close()

    t_total = time.perf_counter() - t_total0
    print(
        json.dumps(
            {
                "rows": total_rows,
                "batches": batches,
                "consumer_sec": round(t_total, 3),
                "consumer_rate": round(total_rows / t_total, 1),
                "db_copy_sec": round(db_copy_sec, 3),
                "db_copy_rate": round(total_rows / db_copy_sec, 1),
            }
        )
    )
    return 0


def s3_client(endpoint: str, access_key: str, secret_key: str):
    import boto3

    return boto3.client(
        "s3",
        endpoint_url=endpoint,
        aws_access_key_id=access_key,
        aws_secret_access_key=secret_key,
        region_name="us-east-1",
    )


def cmd_s3_ensure_bucket(args: argparse.Namespace) -> int:
    """Create S3 bucket if missing."""
    s3 = s3_client(args.endpoint, args.access_key, args.secret_key)
    existing = [b["Name"] for b in s3.list_buckets().get("Buckets", [])]
    if args.bucket not in existing:
        s3.create_bucket(Bucket=args.bucket)
    print("Buckets:", [b["Name"] for b in s3.list_buckets().get("Buckets", [])])
    return 0


def cmd_s3_stats(args: argparse.Namespace) -> int:
    """Summarize archived base backups and WAL segments in S3."""
    s3 = s3_client(args.endpoint, args.access_key, args.secret_key)
    paginator = s3.get_paginator("list_objects_v2")
    total_objs = total_bytes = wal_objs = base_objs = 0
    for page in paginator.paginate(Bucket=args.bucket):
        for obj in page.get("Contents", []):
            total_objs += 1
            total_bytes += obj["Size"]
            if "/wals/" in obj["Key"]:
                wal_objs += 1
            elif "/base/" in obj["Key"]:
                base_objs += 1
    print(
        f"Total objects: {total_objs} | Base backup files: {base_objs} | "
        f"Archived WAL files: {wal_objs} | Total size: {total_bytes / 1048576:.2f} MB"
    )
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="db-labs benchmark & chaos runner")
    sub = parser.add_subparsers(dest="command", required=True)

    p_tp = sub.add_parser("throughput", help="N-thread 1-row ACID write benchmark")
    p_tp.add_argument("--targets", nargs="+", required=True, help="host:port:dbname:user:pw_env")
    p_tp.add_argument("--table", required=True)
    p_tp.add_argument("--workers", type=int, default=16)
    p_tp.add_argument("--duration", type=float, default=15.0)
    p_tp.add_argument("--sslmode", default="prefer")
    p_tp.set_defaults(func=cmd_throughput)

    p_ch = sub.add_parser("chaos-writers", help="Concurrent checksummed writers until stop_file")
    p_ch.add_argument("--targets", nargs="+", required=True)
    p_ch.add_argument("--table", required=True)
    p_ch.add_argument("--workers", type=int, default=8)
    p_ch.add_argument("--stop-file", required=True)
    p_ch.add_argument("--acked-prefix", required=True)
    p_ch.add_argument("--summary-file", required=True)
    p_ch.add_argument("--sslmode", default="prefer")
    p_ch.set_defaults(func=cmd_chaos_writers)

    p_dk = sub.add_parser("dump-keys", help="Dump order_id|md5 keys and verify MD5 integrity")
    p_dk.add_argument("--target", required=True)
    p_dk.add_argument("--table", required=True)
    p_dk.add_argument("--out", required=True)
    p_dk.add_argument("--sslmode", default="prefer")
    p_dk.set_defaults(func=cmd_dump_keys)

    p_si = sub.add_parser("single-insert", help="Baseline single-row INSERT benchmark")
    p_si.add_argument("--table", default="events_ingest")
    p_si.add_argument("--workers", type=int, default=8)
    p_si.add_argument("--rows", type=int, default=4000)
    p_si.add_argument("--payload-bytes", type=int, default=80)
    p_si.set_defaults(func=cmd_single_insert)

    p_rp = sub.add_parser("redpanda-produce", help="Produce events to Redpanda/Kafka")
    p_rp.add_argument("--bootstrap", default="redpanda.default.svc.cluster.local:9092")
    p_rp.add_argument("--topic", default="events")
    p_rp.add_argument("--events", type=int, default=100000)
    p_rp.add_argument("--payload-bytes", type=int, default=80)
    p_rp.set_defaults(func=cmd_redpanda_produce)

    p_rc = sub.add_parser("redpanda-copy", help="Consume from Redpanda and COPY to PostgreSQL")
    p_rc.add_argument("--bootstrap", default="redpanda.default.svc.cluster.local:9092")
    p_rc.add_argument("--topic", default="events")
    p_rc.add_argument("--table", default="events_ingest")
    p_rc.add_argument("--events", type=int, default=100000)
    p_rc.add_argument("--batch-size", type=int, default=2000)
    p_rc.set_defaults(func=cmd_redpanda_copy)

    p_s3b = sub.add_parser("s3-ensure-bucket", help="Create S3 bucket if missing")
    p_s3b.add_argument("--endpoint", default="http://minio.default.svc.cluster.local:9000")
    p_s3b.add_argument("--access-key", default="minioadmin")
    p_s3b.add_argument("--secret-key", default="minioadmin123")
    p_s3b.add_argument("--bucket", default="pg-backups")
    p_s3b.set_defaults(func=cmd_s3_ensure_bucket)

    p_s3s = sub.add_parser("s3-stats", help="List S3 backup and WAL archive stats")
    p_s3s.add_argument("--endpoint", default="http://minio.default.svc.cluster.local:9000")
    p_s3s.add_argument("--access-key", default="minioadmin")
    p_s3s.add_argument("--secret-key", default="minioadmin123")
    p_s3s.add_argument("--bucket", default="pg-backups")
    p_s3s.set_defaults(func=cmd_s3_stats)

    return parser


def main() -> int:
    parser = build_parser()
    args = parser.parse_args()
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
