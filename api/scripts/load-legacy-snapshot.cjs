// One-off: load the legacy data snapshot (made by ops/legacy/migrate_legacy.py, then pg_dump --data-only --inserts)
// from the private backup bucket into an empty production database. Runs in the backend pre-deploy only when
// LEGACY_SNAPSHOT_KEY is set; refuses if the database already has users. Single transaction: all or nothing.
const { S3Client, GetObjectCommand } = require("@aws-sdk/client-s3");
const { gunzipSync } = require("node:zlib");
const postgres = require("postgres");

(async () => {
  const key = process.env.LEGACY_SNAPSHOT_KEY;
  if (!key)
    return console.log(
      "legacy snapshot: LEGACY_SNAPSHOT_KEY not set, skipping",
    );
  const sql = postgres(process.env.DATABASE_URL, {
    max: 1,
    onnotice: () => {},
  });
  try {
    const [{ n }] = await sql`select count(*)::int as n from public.users`;
    if (n > 0)
      return console.log(
        `legacy snapshot: database already has ${n} users, skipping`,
      );
    const s3 = new S3Client({
      endpoint: process.env.S3_ENDPOINT,
      region: process.env.S3_REGION || "auto",
      credentials: {
        accessKeyId: process.env.S3_ACCESS_KEY,
        secretAccessKey: process.env.S3_SECRET_KEY,
      },
      forcePathStyle: true,
    });
    const obj = await s3.send(
      new GetObjectCommand({
        Bucket: process.env.LEGACY_SNAPSHOT_BUCKET || "komputy-backups",
        Key: key,
      }),
    );
    const text = gunzipSync(
      Buffer.from(await obj.Body.transformToByteArray()),
    ).toString("utf8");
    await sql.begin((tx) => tx.unsafe(text));
    const [c] =
      await sql`select (select count(*) from public.users)::int u, (select count(*) from public.tenants)::int t, (select count(*) from public.ecl_runs)::int r, (select count(*) from public.ecl_ead_results)::int e`;
    console.log(
      `legacy snapshot: loaded users=${c.u} tenants=${c.t} ecl_runs=${c.r} ead_results=${c.e}`,
    );
  } finally {
    await sql.end();
  }
})().catch((e) => {
  console.error("legacy snapshot: failed", e);
  process.exit(1);
});
