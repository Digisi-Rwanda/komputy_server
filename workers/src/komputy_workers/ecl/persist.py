"""Bulk insert of compute results and the PD observation snapshot.

Port of komputy_server apps/results/{bulk_insert,pd_observation}.py onto the Drizzle tables (ecl_pd_results,
ecl_lgd_results, ecl_ead_results, ecl_loan_summaries, ecl_run_exceptions, ecl_pd_observation_snapshots).
Rows go in with COPY on the caller's connection (same transaction), floats into numeric at the column's scale.
COPY goes into a temporary table, then INSERT ... SELECT: Postgres refuses COPY FROM on a table with row-level security.
"""

from __future__ import annotations

import json
from datetime import date
from decimal import Decimal
from typing import Any

import pandas as pd
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import AsyncConnection

from komputy_workers.ecl.common import new_id
from komputy_workers.ecl.domain.pd_preview import PdPreview
from komputy_workers.runtime.db import table

BATCH_SIZE = 50_000

PD_COLS = ("id", "run_id", "tenant_id", "segment", "month", "transition",
           "s1_prob", "s2_prob", "s3_prob", "marginal_pd", "cure_rate")
LGD_COLS = ("id", "run_id", "tenant_id", "loan_id", "customer_id", "eir", "sum_discounted_collat", "detail")
EAD_COLS = ("id", "run_id", "tenant_id", "loan_id", "customer_id", "segment", "stage",
            "snapshot_date", "period_since_orig", "period_to_discount",
            "monthly_instalment", "bal_after_repayment", "bal_after_missed",
            "marginal_pd", "cure_rate", "treatment", "pd_rule", "lgw", "lgd", "credit_loss", "discounted_ecl")
SUMMARY_COLS = ("id", "run_id", "tenant_id", "loan_id", "customer_id", "segment", "stage", "reporting_date",
                "outstanding", "discounted_collateral", "ecl_before_cap", "ecl_capped", "total_ecl")
EXCEPTION_COLS = ("id", "run_id", "tenant_id", "seq", "category", "dataset", "loan_id", "customer_id",
                  "field", "value", "issue", "action")
RESULT_TABLES = ("ecl_pd_results", "ecl_lgd_results", "ecl_ead_results", "ecl_loan_summaries", "ecl_run_exceptions")


async def _copy(conn: AsyncConnection, tbl: str, cols: tuple[str, ...], records: list[tuple[Any, ...]]) -> int:
    if not records:
        return 0
    raw = await conn.get_raw_connection()
    pg = raw.driver_connection  # psycopg AsyncConnection, inside the caller's transaction
    assert pg is not None
    names, tmp = ", ".join(cols), f"load_{tbl}"
    async with pg.cursor() as cur:  # type: ignore[union-attr]
        await cur.execute(f"CREATE TEMP TABLE {tmp} ON COMMIT DROP AS SELECT {names} FROM {tbl} WITH NO DATA")  # noqa: S608 (our own table and column names)
        for i in range(0, len(records), BATCH_SIZE):
            async with cur.copy(f"COPY {tmp} ({names}) FROM STDIN") as copy:
                for rec in records[i : i + BATCH_SIZE]:
                    await copy.write_row(rec)
        await cur.execute(f"INSERT INTO {tbl} ({names}) SELECT {names} FROM {tmp}")  # noqa: S608
        await cur.execute(f"DROP TABLE {tmp}")
    return len(records)


def _to_decimal(value: Any) -> Decimal:
    if value is None or (isinstance(value, float) and pd.isna(value)):
        return Decimal("0")
    return Decimal(str(value))


def _num(df: pd.DataFrame, col: str) -> list[float]:
    """Required numeric column as Python floats; a missing value is stored as 0."""
    return pd.to_numeric(df[col], errors="coerce").fillna(0.0).astype(float).tolist()


def _opt(df: pd.DataFrame, col: str) -> list[float | None]:
    values = pd.to_numeric(df[col], errors="coerce").astype(object)
    return values.where(values.notna(), None).tolist()


def _text(df: pd.DataFrame, col: str) -> list[str]:
    return df[col].astype(str).tolist()


def _dates(df: pd.DataFrame, col: str) -> list[date]:
    return pd.to_datetime(df[col]).dt.date.tolist()


def pd_records(run_id: str, tenant_id: str, df: pd.DataFrame) -> list[tuple[Any, ...]]:
    return [
        (new_id(), run_id, tenant_id, str(r["SEGMENT"]), int(r["Month"]), str(r["Transition"]),
         float(r["Stage_1_prob"]), float(r["Stage_2_prob"]), float(r["Stage_3_prob"]),
         float(r["Marginal_PD"]), float(r["Cure_Rate"]))
        for r in df.to_dict(orient="records")
    ]


def _s(v: Any) -> str:
    return str(_to_decimal(v))


def lgd_detail(r: dict[str, Any], parameters: dict[str, dict[str, float]]) -> str:
    """Step 1 walkthrough for one loan (lgd_engine columns), decimals as strings; factor = (1 - haircut) x (1 + EIR)^-years."""
    eir = float(r["Collateral EIR"] or 0)
    coll = []
    for t in [c[len("Allocated "):] for c in r if c.startswith("Allocated ")]:
        p = parameters.get(t)
        factor = (1.0 - p["haircut"]) * (1.0 + eir) ** (-p["time_to_realize"]) if p else 0.0
        coll.append({"type": t, "value": _s(r.get(t)), "allocated": _s(r[f"Allocated {t}"]),
                     "haircut": _s(p["haircut"]) if p else None, "years": _s(p["time_to_realize"]) if p else None,
                     "factor": _s(factor), "discounted": _s(r[f"Discounted {t}"])})
    return json.dumps({"outstanding": _s(r.get("Outstanding Amount")), "customerExposure": _s(r.get("Total Customer Exposure")),
                       "proportion": _s(r.get("Loan Proportion")), "collateral": coll})


def lgd_records(run_id: str, tenant_id: str, df: pd.DataFrame, parameters: dict[str, dict[str, float]] | None = None) -> list[tuple[Any, ...]]:
    return [
        (new_id(), run_id, tenant_id, str(r["Loan ID"]), str(r["Customer ID"]),
         _to_decimal(r["Collateral EIR"]), _to_decimal(r["Discounted Collateral"]),
         lgd_detail(r, parameters) if parameters is not None else None)
        for r in df.to_dict(orient="records")
    ]


def ead_records(run_id: str, tenant_id: str, df: pd.DataFrame) -> list[tuple[Any, ...]]:
    n = len(df)
    return list(
        zip(
            [new_id() for _ in range(n)], [run_id] * n, [tenant_id] * n,
            _text(df, "Loan ID"), _text(df, "Customer ID"), _text(df, "SEGMENT"), _text(df, "Stage"),
            _dates(df, "Snapshot Date"),
            df["Period Since Origination"].astype(int).tolist(),
            df["Period to Be Discounted"].astype(int).tolist(),
            _num(df, "Monthly Instalment"), _num(df, "Balance After Repayment"),
            _num(df, "Balance After Missed Payment"),
            _opt(df, "Marginal PD"), _opt(df, "Cure Rate"), _text(df, "Treatment"), _text(df, "PD Rule"),
            _num(df, "LGW"), _num(df, "LGD"), _num(df, "Credit Loss"), _num(df, "Discounted ECL"),
            strict=True,
        )
    )


def summary_records(run_id: str, tenant_id: str, df: pd.DataFrame) -> list[tuple[Any, ...]]:
    n = len(df)
    return list(
        zip(
            [new_id() for _ in range(n)], [run_id] * n, [tenant_id] * n,
            _text(df, "Loan ID"), _text(df, "Customer ID"), _text(df, "SEGMENT"), _text(df, "Stage"),
            _dates(df, "Reporting Date"),
            _num(df, "Outstanding Amount"), _num(df, "Discounted Collateral"), _num(df, "ECL Before Cap"),
            (df["ECL Capped"] == "Yes").tolist(), _num(df, "Total ECL"),
            strict=True,
        )
    )


def exception_records(run_id: str, tenant_id: str, exceptions: list[Any]) -> list[tuple[Any, ...]]:
    return [
        (new_id(), run_id, tenant_id, seq, e.category, e.dataset, e.loan_id or "", e.customer_id or "",
         e.field, e.value or "", e.issue, e.action)
        for seq, e in enumerate(exceptions)
    ]


async def insert_pd(conn: AsyncConnection, run_id: str, tenant_id: str, df: pd.DataFrame) -> int:
    return await _copy(conn, "ecl_pd_results", PD_COLS, pd_records(run_id, tenant_id, df))


async def insert_lgd(conn: AsyncConnection, run_id: str, tenant_id: str, df: pd.DataFrame,
                     parameters: dict[str, dict[str, float]] | None = None) -> int:
    return await _copy(conn, "ecl_lgd_results", LGD_COLS, lgd_records(run_id, tenant_id, df, parameters))


async def insert_ead(conn: AsyncConnection, run_id: str, tenant_id: str, df: pd.DataFrame) -> int:
    return await _copy(conn, "ecl_ead_results", EAD_COLS, ead_records(run_id, tenant_id, df))


async def insert_summaries(conn: AsyncConnection, run_id: str, tenant_id: str, df: pd.DataFrame) -> int:
    return await _copy(conn, "ecl_loan_summaries", SUMMARY_COLS, summary_records(run_id, tenant_id, df))


async def insert_exceptions(conn: AsyncConnection, run_id: str, tenant_id: str, exceptions: list[Any]) -> int:
    return await _copy(conn, "ecl_run_exceptions", EXCEPTION_COLS, exception_records(run_id, tenant_id, exceptions))


async def delete_results(conn: AsyncConnection, run_id: str) -> None:
    for name in RESULT_TABLES:
        t = table(name)
        await conn.execute(t.delete().where(t.c.run_id == run_id))


async def upsert_pd_observation(
    conn: AsyncConnection, *, run_id: str, tenant_id: str, engine_version: str, payload: dict[str, Any]
) -> None:
    # Upsert, not delete+insert: overlapping jobs for one run otherwise race on the unique run_id.
    t = table("ecl_pd_observation_snapshots")
    await conn.execute(
        pg_insert(t)
        .values(id=new_id(), run_id=run_id, tenant_id=tenant_id, engine_version=engine_version, payload=payload)
        .on_conflict_do_update(
            index_elements=[t.c.run_id],
            set_={"tenant_id": tenant_id, "engine_version": engine_version, "payload": payload},
        )
    )


async def persist_pd_observation(conn: AsyncConnection, *, run_id: str, tenant_id: str, preview: PdPreview) -> None:
    from komputy_workers.ecl.validate import preview_out

    await upsert_pd_observation(
        conn,
        run_id=run_id,
        tenant_id=tenant_id,
        engine_version=preview.engine_version,
        payload=preview_out(preview).model_dump(),
    )
