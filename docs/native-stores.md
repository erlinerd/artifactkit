# Native Postgres and Supabase stores (ADR 0007, step 5)

Three things landed together for Postgres (`artifactkit/adapters/postgres`) and Supabase
(`artifactkit/adapters/supabase`):

1. **The artifact store keeps the runtime declaration.** `capabilities` and `contract` are columns on the
   artifact row, `StoreCapabilities.keepsRuntimeDeclaration` is `true`, and publishing a page that declares
   capabilities is no longer refused as `unsupported` on these stores.
2. **`GrantStore`**: who besides the owner may use an artifact, and at what level (`artifact_grant`).
3. **`DocStore`**: the `db` capability's documents (`artifact_document`), with queries pushed down to SQL and
   atomic batches. Declared as `nativeQuery`, `atomicBatch` and `atomicConditionalWrite` all `true`.

Both adapters now return `grants` and `docs` next to `store`, `bodies` and `comments`:

```ts
const adapter = createPostgresAdapter(pool);           // or createSupabaseAdapter(serviceRoleClient)
const deps = {
  store: adapter.store, bodies: adapter.bodies, comments: adapter.comments,
  caps: { grants: adapter.grants, docs: adapter.docs },
  runtime,
};
```

`AssetStore` has no native adapter yet. **TODO (docs only, not built here):** when the `AssetStore` port lands,
its Postgres/Supabase adapter (a table for the metadata, bytes in `bytea` or in object storage) joins this
schema and this page; nothing below depends on it.

## What to run, and in what order

The schema is **additive and idempotent**: `create table if not exists`, `alter table ... add column if not
exists`, `create or replace function`. Run it as often as you like; running it on a database that already has
artifactkit installed at the previous version changes no existing row and drops nothing.

1. **Back up** (`pg_dump`, or a Supabase backup). Nothing here is destructive, but it is cheap.
2. **Run the schema with a privileged connection, before deploying the new code.**
   - Postgres: `adapter.schema` (also `SCHEMA_SQL`, `STATE_SCHEMA_SQL`, `EVENTS_SCHEMA_SQL` and
     `RUNTIME_SCHEMA_SQL` individually) through `psql -f`, your migration tool, or `await pool.query(adapter.schema)`
     at boot. The runtime part adds two tables (`artifact_grant`, `artifact_document`), four helper functions and
     twelve entry points named `artifactkit_*`, in the connection's default schema.
   - Supabase: apply `SUPABASE_SCHEMA_SQL` via the SQL editor, `supabase db push`, a direct Postgres connection, or the Management API. This creates the private grant, document and activity tables, and the service-role RPCs for reading and writing them. The aggregate `adapter.schema` also includes the optional collaboration and analytics migrations.
3. **Verify the installed version.** On Postgres, `select artifactkit_schema_version();` returns `2`. On Supabase, `select public.artifactkit_schema_version();` returns `3`. A v2 Supabase host can keep serving its existing documents during rollout. Its viewer reports `db.live === false` until the v3 cursor is available.
4. **Deploy the new code.**

Why this order: the new adapter selects the new columns and calls the new functions on its first request. A
Postgres adapter against an unmigrated database fails with `artifactkit schema is not installed or is out of
date ... Run adapter.schema`. The Supabase adapter notices an old schema **before** writing a declaration (it
calls `artifactkit_schema_version`; an older `artifactkit_put` would accept the call and silently drop the
declaration) and refuses with `unsupported` naming `SUPABASE_SCHEMA_SQL`. A page that declares nothing still
publishes on an old Supabase schema; grants and documents calls fail with "schema is not installed" until it runs.

### Upgrading an existing install

Nothing to convert. Existing artifact rows get `capabilities = null, contract = null`, which reads back exactly as
before (no `capabilities` or `contract` keys on the metadata). Grants and documents start empty. A page published
earlier can be given a declaration with an ordinary `artifact_update`. Existing `artifact_state` keys are not
touched; `db` uses its own table, so nothing a page stored through `artifactkit.storage` moves.

The first migration of a large `artifact_meta` is fast: adding a nullable column with no default is a catalog
change in Postgres 11+, and the new tables are empty when their indexes are built. No table rewrite, no long lock.

Old and new code are compatible both ways during a rolling deploy, in this order (schema first):

| | old code | new code |
|---|---|---|
| new schema | works; it never names the new columns, so declarations it did not write are left alone (Postgres: it does not touch them; Supabase: `artifactkit_put` keeps the stored declaration when the key is absent) | works |
| old schema | works | Postgres: errors loudly. Supabase: reads work; a declaring publish is refused; grants/docs say the schema is missing |

### Applying it next to the collaboration schema

A deployment that also adopts the collaboration features (persistent state, access settings, leads, analytics)
runs **three** migrations. They are independent (no table or function name is shared) and each is idempotent,
so a wrong order does not corrupt anything, but only this order is the tested one and the one `adapter.schema`
concatenates:

1. `SUPABASE_SCHEMA_SQL`: the base artifact tables, then the native stores of this page (`artifact_grant`,
   `artifact_document`, the replaced `artifactkit_get` and `artifactkit_put`, `artifactkit_schema_version`),
   then the PostgREST reload.
2. `SUPABASE_COLLABORATION_SCHEMA_SQL`: `artifact_state`, `artifact_access`, `artifact_lead` and the RPCs
   `artifactkit_state`, `artifactkit_access` and `artifactkit_leads`. It needs `artifact_meta` from step 1
   (foreign key, cascade on delete).
3. `SUPABASE_ANALYTICS_SCHEMA_SQL`: `artifact_view` and the RPCs
   `artifactkit_record_view` and `artifactkit_analytics`. It reads `comment_thread` and `comment` from step 1.

Do not run an older copy of the base schema after step 1: it would put back the version of `artifactkit_put`
that forgets the declaration (the adapter refuses declaring publishes when it sees that, see above). Running all
three again is always safe. After the run, `SUPABASE_RPC_NAMES` lists every function and the Supabase
conformance suite checks the database holds exactly those, and eleven tables in the `artifactkit` schema, each
with row level security on.

`GrantStore` and the collaboration `AccessStore` are different stores today: `grants` (this page) holds
ADR 0007 capability grants, `access` holds the collaboration `AccessSettings` document. ADR 0006 section 5
(mapping of access roles onto levels) makes `AccessSettings` the single source of truth when an artifact has
access settings; the capability service reads the level from it and `artifact_grant` rows remain for grants
that settings cannot express.

## The upload-ticket ledger

Upload tickets (ADR 0007 section 8) let a caller `PUT` a large page straight to the host instead of passing it
through an agent. Single use only works across instances if the ledger is shared, so both adapters now return
`tickets` next to `store`:

```ts
const deps = { ..., caps: { grants: adapter.grants, docs: adapter.docs, tickets: adapter.tickets } };
```

It is one table (`artifact_upload_ticket`; in the private `artifactkit` schema on Supabase) and, on Supabase, one RPC
(`public.artifactkit_upload_ticket`, `service_role` only, RLS on, not `SECURITY DEFINER`; on Postgres the equivalent
function is `artifact_upload_ticket_put`). `take` deletes and returns the row in one statement; an expired row is
deleted too and reported as absent. `put` takes an advisory lock so admission and insert are one step, removes up to
500 expired rows, and refuses past 10,000 outstanding tickets, so the table stays small with no scheduled job.

**Migration.** It is separate, additive and idempotent, and references no other table, so it can run on top of any
earlier step, as often as you like:

- Postgres: `UPLOAD_TICKET_SCHEMA_SQL` (also the end of `adapter.schema`).
- Supabase: `SUPABASE_UPLOAD_TICKETS_SCHEMA_SQL` (also the end of `adapter.schema`), through the same route as the
  others (SQL editor, `supabase db push`, `psql -f`). Four migrations in all, in this order: `SUPABASE_SCHEMA_SQL`,
  `SUPABASE_COLLABORATION_SCHEMA_SQL`, `SUPABASE_ANALYTICS_SCHEMA_SQL`, `SUPABASE_UPLOAD_TICKETS_SCHEMA_SQL`.
- `artifactkit_schema_version()` does not change (still `2`): the ledger is not part of the runtime declaration.
  Verify with `select to_regclass('artifactkit.artifact_upload_ticket');` (Supabase) or
  `select to_regclass('public.artifact_upload_ticket');` (Postgres). `SUPABASE_RPC_NAMES` now lists 30 functions and
  the Supabase conformance suite expects twelve tables with RLS.

Deploying code that wires `tickets` before the migration runs is safe: the mint fails with a message naming
`SUPABASE_UPLOAD_TICKETS_SCHEMA_SQL` and nothing else is affected. Rollback is
`drop table artifactkit.artifact_upload_ticket;` and `drop function public.artifactkit_upload_ticket(text,text,jsonb,bigint);`
(Postgres: `drop table artifact_upload_ticket;` and `drop function artifact_upload_ticket_put(jsonb,bigint);`), which only
forgets tickets that were still outstanding.

## Invites (ADR 0009)

The invite ledger is two tables and no functions: `artifact_invite` (one row per mailed credential, keyed
by a digest the runtime signer produced) and `artifact_view` (append-only reads). It is not part of the
runtime declaration and `artifactkit_schema_version()` does not change.

Apply `INVITE_SCHEMA_SQL` (Postgres) or the same statements in the private schema (Supabase). Verify with
`select to_regclass('public.artifact_invite');`. Deploying code that wires `invites` before the migration
runs is safe: the write fails with a message naming `INVITE_SCHEMA_SQL`, reads still serve.

Removing it is `drop table artifact_view; drop table artifact_invite;` — in that order, because the view
references the invite. It deletes the attribution record only; the pages, grants and mails are untouched.

## Rollback

**Code rollback is always safe and needs no SQL**: the previous release ignores the new columns, tables and
functions, and artifacts that declared capabilities keep the declaration (it just is not served by that release,
which refuses a *new* declaring publish on these stores, as before). Leave the schema in place; it is inert.

Removing the schema is only for decommissioning, and **it deletes every grant, every document and every stored
runtime declaration**. Take a backup first.

Postgres (drops only what step 5 added):

```sql rollback-postgres
drop function if exists artifactkit_doc_query(text, text, jsonb, jsonb, text, text, jsonb, integer);
drop function if exists artifactkit_doc_batch(text, jsonb);
drop function if exists artifactkit_doc_apply(text, jsonb);
drop function if exists artifactkit_doc_remove_artifact(text);
drop function if exists artifactkit_doc_count(text, text);
drop function if exists artifactkit_doc_list(text, text);
drop function if exists artifactkit_doc_get(text, text);
drop function if exists artifactkit_grant_remove_artifact(text);
drop function if exists artifactkit_grant_list(text);
drop function if exists artifactkit_grant_remove(text, text);
drop function if exists artifactkit_grant_put(jsonb);
drop function if exists artifactkit_schema_version();
drop function if exists artifactkit_doc_matches(jsonb, jsonb);
drop function if exists artifactkit_doc_in(jsonb, jsonb);
drop function if exists artifactkit_doc_cmp(jsonb, jsonb);
drop function if exists artifactkit_doc_rank(jsonb);
drop table if exists artifact_document;
drop table if exists artifact_grant;
alter table artifact_meta drop column if exists capabilities;
alter table artifact_meta drop column if exists contract;
```

Supabase: first re-run the **previous release's** `SUPABASE_SCHEMA_SQL` (install that version, print the constant,
run it). It restores the old `artifactkit_get` and `artifactkit_put`, which the new ones would otherwise leave
referencing columns you are about to drop. Then:

```sql rollback-supabase
drop function if exists public.artifactkit_write_events(text,jsonb,jsonb);
drop function if exists public.artifactkit_read_events(text,bigint,integer);
drop function if exists public.artifactkit_append_events(jsonb);
drop table if exists artifactkit.artifact_events;
drop function if exists public.artifactkit_doc_query(text, text, jsonb, jsonb, text, text, jsonb, integer);
drop function if exists public.artifactkit_doc_batch(text, jsonb);
drop function if exists public.artifactkit_doc_apply(text, jsonb);
drop function if exists public.artifactkit_doc_remove_artifact(text);
drop function if exists public.artifactkit_doc_count(text, text);
drop function if exists public.artifactkit_doc_list(text, text);
drop function if exists public.artifactkit_doc_get(text, text);
drop function if exists public.artifactkit_grant_remove_artifact(text);
drop function if exists public.artifactkit_grant_list(text);
drop function if exists public.artifactkit_grant_remove(text, text);
drop function if exists public.artifactkit_grant_put(jsonb);
drop function if exists public.artifactkit_schema_version();
drop function if exists artifactkit.doc_matches(jsonb, jsonb);
drop function if exists artifactkit.doc_in(jsonb, jsonb);
drop function if exists artifactkit.doc_cmp(jsonb, jsonb);
drop function if exists artifactkit.doc_rank(jsonb);
drop table if exists artifactkit.artifact_document;
drop table if exists artifactkit.artifact_grant;
alter table artifactkit.artifact_meta drop column if exists capabilities;
alter table artifactkit.artifact_meta drop column if exists contract;
notify pgrst, 'reload schema';
```

`tests/runtime-stores.test.ts` runs both blocks against a migrated database, so they cannot rot.

## How the stores work

### One definition, two homes

`src/adapters/sql/runtime-schema.ts` renders the same functions for both: unqualified names for Postgres,
`artifactkit.*` tables and helpers plus thin `public.artifactkit_*` entry points for Supabase (SECURITY INVOKER,
`search_path = ''`, `revoke ... from public, anon, authenticated`, `grant execute ... to service_role`, RLS on, no
policies, private schema not exposed through the Data API). `src/adapters/sql/rpc-stores.ts` is the store logic
on top: it only calls `call(fn, args)`. Postgres supplies `select fn(name => $1::jsonb, ...)` over the injected
three-method pool; Supabase supplies `client.rpc`. That is why the Postgres adapter needs functions at all: the
injected pool has no transaction handle (a pooled `query` may land on any connection), so an atomic batch has to be
one statement, and a function is one statement on every driver. The same shape lets the Supabase adapter keep its
"no SQL over the wire, no direct connection" model exactly.

Nothing takes SQL text. A query arrives as a jsonb array of `{field, op, value}` and is evaluated by a SQL function
that compares `op` against literals; there is no dynamic SQL, so there is nothing to inject into. Field names are
bind values, never identifiers. (The test suite includes a hostile field name and an unknown operator.)

### Documents table

`artifact_document(artifact_id, path, parent, id, data jsonb, version, created_at, updated_at, updated_by)`,
primary key `(artifact_id, path)`, `check (path = parent || '/' || id)`. `parent` is the collection path and `id`
the last segment; both and `path` use the `"C"` collation so ordering is by code point. Timestamps are `text`, as
the domain produces them (ISO strings), so a round trip cannot change a value. Grants keep `created_at` as text for
the same reason.

Indexes, and the choice behind them:

- `(artifact_id, parent, id)`: reading a collection, and the default order (`id` ascending).
- **GIN `(data jsonb_path_ops)` rather than generated columns.** Fields are chosen by pages at publish time, so
  there is no fixed set of columns to generate. The adapter derives a containment prefilter (`data @> {...}`) from
  a query's `field == scalar` and `field array-contains scalar` clauses; the GIN index answers that, and every
  clause is still evaluated exactly after it. So equality and tag-style lookups are index-assisted.
- **Range and order-by fields are not indexed.** They are evaluated over the documents of one collection (the
  rows `(artifact_id, parent)` selects), sorted in SQL. Measured on Postgres 16, 20,000 documents of about 300
  bytes in one collection, one connection, one machine: no `where`, limit 20: ~40 ms; order by a numeric field,
  limit 20: ~80 ms; a range predicate that matches 1%: ~60 ms; an equality on a field with 50 values plus an order:
  ~7 ms; `array-contains`: ~12 ms; the whole collection read back: ~130 ms. Those are single-run indications, not a
  benchmark. A collection a hundred times bigger is a hundred times the scan; that is what
  `maxDocsPerCollection` (default 50,000, configurable) bounds, and `countIn` lets the application check a
  collection's size without reading it.

### Query pushdown, and where it stops

`src/domain/db/query.ts` is the reference. The SQL path is held to it by property tests that generate random
documents (mixed types, missing fields, arrays, objects, unicode), random queries and cursor chains, page through
both, and compare ids, order and next cursor. Where SQL and the evaluator cannot agree, the adapter does not
guess; it sends only what SQL answers exactly and lets the evaluator finish:

| case | handled by |
|---|---|
| `==`, `!=`, `in`, `not-in` with scalar (or array-of-scalar) values; `<`..`>=` and `array-contains` with scalars; ordering by numbers, strings, booleans; missing fields last; cursor by sort tuple (value or missing, then id) | SQL |
| a clause whose value contains an object (jsonb equality ignores key order, `JSON.stringify` does not) | evaluator |
| a range comparison or cursor value that is a string containing a character from U+E000 up or an astral character (SQL compares code points, the evaluator UTF-16 code units; they differ only there) | evaluator |
| ordering by a field where any matching document holds an array or object, or a string with such a character | evaluator |

"Evaluator" here means the adapter returns every document that can still match (bounded by
`maxDocsPerCollection`; past it, `resource_exhausted`) and the application's `runQuery` orders, pages and cuts it.

**A contract note for any native `DocStore`:** the application runs the same query again over what a store
returns (after its per-document read-rule filter). So a native result must be in evaluator order, one row longer
than the page (so a next cursor can be computed), and must start strictly after the cursor's sort tuple: the
ordered field's value (or `missing: true` for a row without it, which sorts last), then the id. A cursor is a
position, not a pointer to a row, so it keeps working when its document was deleted, edited or stopped matching,
and rows tied on the ordered value resume by id with none repeated or dropped. This is written on
`DocStore.query` in `src/ports/doc-store.ts`.

### Other limits and differences, stated

- **Key order is not preserved.** jsonb stores object keys in its own order. A document read back has the same
  content, possibly different key order than was written.
- **U+0000 and unpaired surrogates are refused** (`invalid`), because jsonb and text columns cannot hold them. The
  state-backed stores accept them; this is a difference, and it is declared here rather than hidden.
- **Numbers** are stored as exact decimals from `JSON.stringify` of the JavaScript double, so a round trip is
  exact.
- **Batch:** all-or-nothing in one function call; a failed condition rolls back the earlier writes of the batch. An
  unconditional `remove` of a document that is already gone is not a failure. At most 200 writes per call (the
  application caps batches at 50).
- **Concurrent writers:** conditional puts and removes are single conditional statements. Verified on Postgres 16
  with real connections (`ARTIFACTKIT_PG_URL`): eight racing conditional puts, one winner.
- `doc_matches` is declared `STABLE`, not `IMMUTABLE`, deliberately: it calls `jsonb_build_array`, and an immutable
  function whose body calls a stable one cannot be inlined, which cost two orders of magnitude per document.

### Grants

`artifact_grant(artifact_id, subject, kind, subject_id, level, created_at, created_by)`, key
`(artifact_id, subject)` where `subject` is `subjectKey()` (`principal:<id>`, `email:<lowercased>`, `link`).
`subject_id` keeps an email as it was granted; matching is case-insensitive through the key, as in the memory
adapter. A `level` of `owner` is refused by `assertGrant` and by a table check.

## Testing

`npm test` runs these stores on **PGlite** (real Postgres in WASM, no Docker) through the same three-method pool a
`pg` client would be: the shared conformance suite (`tests/conformance.test.ts`), and `tests/runtime-stores.test.ts`
for what is specific (declaration round trip, atomic batches, the SQL-vs-evaluator property tests, the upgrade from
a frozen copy of the previous schema in `tests/fixtures/`, the Supabase lockdown and drift checks, the rollback
blocks above).

Set `ARTIFACTKIT_PG_URL` to run both files against a server as well, with real connections:

```bash
docker run -d --name artifactkit-pg -e POSTGRES_PASSWORD=artifactkit -p 55444:5432 postgres:16-alpine
ARTIFACTKIT_PG_URL=postgres://postgres:artifactkit@127.0.0.1:55444/postgres npm test
```

The property tests default to 20 seeds of 40 queries per store; `ARTIFACTKIT_PROP_SEEDS` and
`ARTIFACTKIT_PROP_QUERIES` raise it. PGlite serialises statements, so races there show the guards are correct, not
behaviour under load; the server run covers real concurrency.

## Not verified here

- Supabase itself (PostgREST, the real `service_role` JWT path, `notify pgrst`): the Supabase adapter is tested
  against PGlite with the RPCs called under a `service_role`/`anon`/`authenticated` role, which exercises the SQL
  and the grants but not PostgREST's argument coercion or `max-rows`.
- Load: no multi-thousand-writer test; see the single-run numbers above.
- PgBouncer in transaction mode: nothing here uses session state, so it should work; not run.
