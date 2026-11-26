# /// script
# requires-python = ">=3.11"
# dependencies = ["psycopg[binary]>=3.1"]
# ///
"""One-off copy of the legacy Komputy DB (public + engine schemas) into the new drizzle schema.

Usage: uv run ops/legacy/migrate_legacy.py --source <legacy url> --target <new url>
Single target transaction; refuses a non-empty target; exits 1 on any count or ECL-sum mismatch (rolled back).
"""
import argparse
import os
import sys
import time

import psycopg

# (source table, target table, {target column: source SQL expression}). Every other target column with the
# same name in the source is copied as-is; target-only columns take their defaults. Order respects FKs.
MAP = [
    ("public.users", "users", {}),
    ("public.auth_accounts", "accounts", {}),
    ("public.tenants", "tenants", {}),
    ("public.tenant_memberships", "tenant_memberships", {}),
    ("public.member_service_roles m", "member_service_roles",
     {"tenant_id": "(select tenant_id from public.tenant_memberships t where t.id = m.membership_id)"}),
    ("public.entitlements", "entitlements", {}),
    ("public.user_notifications", "user_notifications", {}),
    # Legacy audit rows go in unchained (chain_seq null): AuditService.verify only walks chained rows.
    ("public.audit_logs", "audit_logs", {"actor_id": "user_id", "action": "event_type"}),
    ("engine.engine_versions", "engine_versions",
     {"is_current": "status = 'promoted'", "release_date": "created_at::date", "changelog": "'[]'",
      "updated_at": "coalesce(promoted_at, created_at)"}),
    ("engine.pd_validation_thresholds", "ecl_thresholds", {}),
    ("engine.segments", "ecl_segments", {}),
    ("engine.runs", "ecl_runs", {}),
    ("engine.uploads", "ecl_run_uploads", {}),
    ("engine.validation_jobs", "ecl_validation_jobs", {}),
    ("engine.pd_results", "ecl_pd_results", {}),
    ("engine.lgd_results", "ecl_lgd_results", {}),
    ("engine.ead_results", "ecl_ead_results", {}),
    ("engine.ecl_loan_summaries", "ecl_loan_summaries", {}),
    ("engine.run_exceptions", "ecl_run_exceptions", {}),
    ("engine.output_artifacts", "ecl_output_artifacts", {}),
    ("engine.pd_observation_snapshots", "ecl_pd_observation_snapshots", {}),
]
# Transient / superseded, deliberately not copied.
SKIP = ["auth_sessions", "auth_jwks", "auth_two_factor", "email_outbox", "web_migrations", "procrastinate_*",
        "engine.outbox_events", "engine.alembic_version"]

B32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"


def ulid() -> str:
    n = (int(time.time() * 1000) << 80) | int.from_bytes(os.urandom(10), "big")
    return "".join(B32[(n >> (5 * i)) & 31] for i in range(25, -1, -1))


def cols(conn, table: str) -> list[str]:
    schema, name = table.split(".") if "." in table else ("public", table)
    return [r[0] for r in conn.execute(
        "select column_name from information_schema.columns where table_schema=%s and table_name=%s"
        " order by ordinal_position", (schema, name.split()[0]))]


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--source", required=True)
    ap.add_argument("--target", required=True)
    a = ap.parse_args()
    src = psycopg.connect(a.source, autocommit=True)
    tgt = psycopg.connect(a.target)  # one transaction, committed only after verification
    if tgt.execute("select (select count(*) from users) + (select count(*) from tenants)").fetchone()[0]:
        print("target already has users/tenants; refusing (run against an empty, freshly migrated DB)")
        return 1
    counts = {}
    for s_table, t_table, over in MAP:
        s_cols = set(cols(src, s_table))
        if t_table == "engine_versions":  # legacy key is (version, service); new rows need a ULID id
            vs = src.execute(f"select version, service from {s_table}").fetchall()
            over["id"] = "case " + " ".join(f"when version='{v}' and service='{sv}' then '{ulid()}'" for v, sv in vs) + " end"
        pairs = [(c, over.get(c, c)) for c in cols(tgt, t_table) if c in over or c in s_cols]
        sel = ", ".join(e for _, e in pairs)
        with src.cursor().copy(f"COPY (select {sel} from {s_table}) TO STDOUT") as out, \
                tgt.cursor().copy(f"COPY {t_table} ({', '.join(c for c, _ in pairs)}) FROM STDIN") as inp:
            for chunk in out:
                inp.write(chunk)
        counts[(s_table.split()[0], t_table)] = None
    # Platform admins -> staff (new single source of platform roles).
    admins = src.execute("select id, coalesce(platform_role, 'admin') from public.users"
                         " where is_platform_admin or platform_role is not null").fetchall()
    for uid, role in admins:
        tgt.execute("insert into staff(user_id, role) values (%s, %s)",
                    (uid, role if role in ("admin", "sales", "support") else "admin"))

    bad = 0
    print(f"{'source':38} {'target':30} {'src':>8} {'tgt':>8}")
    for s_table, t_table in counts:
        n_s = src.execute(f"select count(*) from {s_table}").fetchone()[0]
        n_t = tgt.execute(f"select count(*) from {t_table}").fetchone()[0]
        bad += n_s != n_t
        print(f"{s_table:38} {t_table:30} {n_s:>8} {n_t:>8}{'  MISMATCH' if n_s != n_t else ''}")
    n_staff = tgt.execute("select count(*) from staff").fetchone()[0]
    bad += n_staff != len(admins)
    print(f"{'users (platform admins)':38} {'staff':30} {len(admins):>8} {n_staff:>8}")

    # Sanity: per-run ECL totals, emails, membership links.
    q_ecl = "select run_id, sum(total_ecl)::text from {} group by 1 order by 1"
    e_s = src.execute(q_ecl.format("engine.ecl_loan_summaries")).fetchall()
    e_t = tgt.execute(q_ecl.format("ecl_loan_summaries")).fetchall()
    r_s = src.execute("select id, status, total_ecl::text from engine.runs order by 1").fetchall()
    r_t = tgt.execute("select id, status::text, total_ecl::text from ecl_runs order by 1").fetchall()
    m_s = src.execute("select u.email, t.slug from public.tenant_memberships m join public.users u on u.id=m.user_id"
                      " join public.tenants t on t.id=m.tenant_id order by 1, 2").fetchall()
    m_t = tgt.execute("select u.email, t.slug from tenant_memberships m join users u on u.id=m.user_id"
                      " join tenants t on t.id=m.tenant_id order by 1, 2").fetchall()
    for name, x, y in [("per-run ECL sum", e_s, e_t), ("runs status/total_ecl", r_s, r_t),
                       ("membership email/tenant", m_s, m_t)]:
        ok = x == y
        bad += not ok
        print(f"check {name}: {'ok' if ok else 'MISMATCH'} {y}")
    if bad:
        tgt.rollback()
        print(f"{bad} mismatch(es); rolled back")
        return 1
    tgt.commit()
    print("committed; skipped (transient): " + ", ".join(SKIP))
    return 0


if __name__ == "__main__":
    sys.exit(main())
