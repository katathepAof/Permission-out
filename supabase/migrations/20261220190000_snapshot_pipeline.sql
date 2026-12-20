begin;

-- Phase 1A: immutable snapshot metadata and fenced publish jobs.
-- Status constraints are discovered from the live catalogs before replacement;
-- this preserves the existing allowed values and adds only publishing.

alter table public.managed_dataset_versions
  add column snapshot_path text,
  add column snapshot_sha256 text,
  add column snapshot_bytes bigint,
  add column snapshot_built_at timestamptz;

alter table public.mod2_site_versions
  add column snapshot_path text,
  add column snapshot_sha256 text,
  add column snapshot_bytes bigint,
  add column snapshot_built_at timestamptz;

alter table public.managed_dataset_versions
  add constraint managed_dataset_versions_snapshot_metadata_check check (
    (snapshot_path is null and snapshot_sha256 is null and snapshot_bytes is null and snapshot_built_at is null)
    or (snapshot_path is not null and snapshot_sha256 ~ '^[a-f0-9]{64}$' and snapshot_bytes > 0 and snapshot_built_at is not null)
  );

alter table public.mod2_site_versions
  add constraint mod2_site_versions_snapshot_metadata_check check (
    (snapshot_path is null and snapshot_sha256 is null and snapshot_bytes is null and snapshot_built_at is null)
    or (snapshot_path is not null and snapshot_sha256 ~ '^[a-f0-9]{64}$' and snapshot_bytes > 0 and snapshot_built_at is not null)
  );

-- Preserve every existing audit action and add only the publish-claim action.
do $$
declare
  c record;
begin
  for c in
    select conrelid::regclass as table_name, conname
    from pg_constraint
    where conrelid in ('public.managed_dataset_audit'::regclass, 'public.mod2_site_audit'::regclass)
      and contype = 'c'
      and pg_get_constraintdef(oid) ilike '%action%'
  loop
    execute format('alter table %s drop constraint %I', c.table_name, c.conname);
  end loop;
  alter table public.managed_dataset_audit
    add constraint managed_dataset_audit_action_check
    check (action in ('upload', 'validate', 'publish', 'rollback', 'fail', 'claim'));
  alter table public.mod2_site_audit
    add constraint mod2_site_audit_action_check
    check (action in ('upload', 'validate', 'publish', 'rollback', 'fail', 'create', 'update', 'delete', 'claim'));
end $$;

do $$
declare
  c record;
begin
  for c in
    select conrelid::regclass as table_name, conname
    from pg_constraint
    where conrelid in ('public.managed_dataset_versions'::regclass, 'public.mod2_site_versions'::regclass)
      and contype = 'c'
      and pg_get_constraintdef(oid) ilike '%status%'
  loop
    execute format('alter table %s drop constraint %I', c.table_name, c.conname);
  end loop;

  alter table public.managed_dataset_versions
    add constraint managed_dataset_versions_status_check
    check (status in ('staging', 'ready', 'publishing', 'active', 'archived', 'failed'));
  alter table public.mod2_site_versions
    add constraint mod2_site_versions_status_check
    check (status in ('staging', 'ready', 'publishing', 'active', 'archived', 'failed'));
end $$;

create table public.dataset_publish_jobs (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('mod1', 'mod2')),
  dataset_id uuid not null,
  version_id uuid not null,
  state text not null check (state in ('queued', 'running', 'succeeded', 'failed')),
  idempotency_key text not null check (char_length(idempotency_key) between 1 and 200),
  attempt integer not null default 0 check (attempt >= 0),
  lease_token uuid,
  lease_until timestamptz,
  error_code text,
  actor_id uuid not null references auth.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (kind, version_id, idempotency_key)
);

create unique index dataset_publish_jobs_one_active_idx
  on public.dataset_publish_jobs (kind, dataset_id)
  where state in ('queued', 'running');

create index dataset_publish_jobs_lease_idx
  on public.dataset_publish_jobs (state, lease_until);

alter table public.dataset_publish_jobs enable row level security;
revoke all on public.dataset_publish_jobs from anon, authenticated;
revoke all on public.dataset_publish_jobs from public;
grant select, insert, update, delete on public.dataset_publish_jobs to service_role;

create or replace function public.claim_publish(
  p_kind text,
  p_dataset_id uuid,
  p_version_id uuid,
  p_actor_id uuid,
  p_idempotency_key text,
  p_lease_seconds integer default 900
)
returns public.dataset_publish_jobs
language plpgsql
security definer
set search_path = public
as $$
declare
  result public.dataset_publish_jobs;
  existing public.dataset_publish_jobs;
  version_status text;
  actual_dataset_id uuid;
  lease uuid := gen_random_uuid();
begin
  if p_kind not in ('mod1', 'mod2') or p_lease_seconds < 1 or p_lease_seconds > 86400 then
    raise exception using errcode = '22023', message = 'invalid publish claim arguments';
  end if;

  if p_kind = 'mod1' then
    select d.id into actual_dataset_id from public.managed_datasets d where d.id = p_dataset_id for update;
    select v.status into version_status from public.managed_dataset_versions v
      where v.id = p_version_id and v.dataset_id = p_dataset_id for update;
  else
    select d.id into actual_dataset_id from public.mod2_site_datasets d where d.id = p_dataset_id for update;
    select v.status into version_status from public.mod2_site_versions v
      where v.id = p_version_id and v.dataset_id = p_dataset_id for update;
  end if;
  if actual_dataset_id is null or version_status is null then
    raise exception using errcode = 'P0002', message = 'publish dataset or version not found';
  end if;

  select * into existing
  from public.dataset_publish_jobs j
  where j.kind = p_kind and j.version_id = p_version_id and j.idempotency_key = p_idempotency_key
  for update;
  if found then
    if existing.dataset_id <> p_dataset_id then
      raise exception using errcode = '23505', message = 'idempotency key conflicts with another dataset';
    end if;
    return existing;
  end if;

  if exists (
    select 1 from public.dataset_publish_jobs j
    where j.kind = p_kind and j.dataset_id = p_dataset_id and j.state in ('queued', 'running')
  ) then
    raise exception using errcode = '23505', message = 'publish_locked';
  end if;
  if version_status <> 'ready' then
    raise exception using errcode = 'P0001', message = 'dataset version is not ready for publish';
  end if;

  insert into public.dataset_publish_jobs(kind, dataset_id, version_id, state, idempotency_key, attempt, lease_token, lease_until, actor_id)
  values (p_kind, p_dataset_id, p_version_id, 'running', p_idempotency_key, 1, lease, now() + make_interval(secs => p_lease_seconds), p_actor_id)
  returning * into result;

  if p_kind = 'mod1' then
    insert into public.managed_dataset_audit(dataset_id, version_id, action, actor_id, detail)
    values (p_dataset_id, p_version_id, 'claim', p_actor_id, jsonb_build_object('job_id', result.id, 'idempotency_key', p_idempotency_key));
  else
    insert into public.mod2_site_audit(dataset_id, version_id, action, detail, actor_id)
    values (p_dataset_id, p_version_id, 'claim', jsonb_build_object('job_id', result.id, 'idempotency_key', p_idempotency_key), p_actor_id);
  end if;

  if p_kind = 'mod1' then
    update public.managed_dataset_versions set status = 'publishing' where id = p_version_id and status = 'ready';
  else
    update public.mod2_site_versions set status = 'publishing' where id = p_version_id and status = 'ready';
  end if;
  if not found then raise exception using errcode = 'P0001', message = 'publish version changed before claim'; end if;
  return result;
exception when unique_violation then
  select * into result from public.dataset_publish_jobs j
    where j.kind = p_kind and j.version_id = p_version_id and j.idempotency_key = p_idempotency_key;
  if found then return result; end if;
  raise exception using errcode = '23505', message = 'publish_locked';
end;
$$;

create or replace function public.finalize_publish(
  p_job_id uuid,
  p_lease_token uuid,
  p_snapshot_path text,
  p_snapshot_sha256 text,
  p_snapshot_bytes bigint,
  p_actor_id uuid
)
returns public.dataset_publish_jobs
language plpgsql
security definer
set search_path = public
as $$
declare
  job public.dataset_publish_jobs;
  initial_job public.dataset_publish_jobs;
  previous_version_id uuid;
begin
  if p_snapshot_path is null or p_snapshot_sha256 !~ '^[a-f0-9]{64}$' or p_snapshot_bytes <= 0 then
    raise exception using errcode = '22023', message = 'invalid snapshot metadata';
  end if;
  select * into initial_job from public.dataset_publish_jobs j where j.id = p_job_id;
  if not found then
    raise exception using errcode = 'P0001', message = 'publish lease is not valid';
  end if;

  -- All multi-table paths lock dataset -> version -> job.
  if initial_job.kind = 'mod1' then
    select d.active_version_id into previous_version_id from public.managed_datasets d where d.id = initial_job.dataset_id for update;
    perform 1 from public.managed_dataset_versions v where v.id = initial_job.version_id and v.dataset_id = initial_job.dataset_id for update;
  else
    select d.active_version_id into previous_version_id from public.mod2_site_datasets d where d.id = initial_job.dataset_id for update;
    perform 1 from public.mod2_site_versions v where v.id = initial_job.version_id and v.dataset_id = initial_job.dataset_id for update;
  end if;
  select * into job from public.dataset_publish_jobs j where j.id = p_job_id for update;
  if not found or job.kind <> initial_job.kind or job.dataset_id <> initial_job.dataset_id or job.version_id <> initial_job.version_id
     or job.state <> 'running' or job.lease_token is distinct from p_lease_token or job.lease_until <= now() then
    raise exception using errcode = 'P0001', message = 'publish lease is not valid';
  end if;
  if p_snapshot_path !~ ('^' || job.kind || '/' || job.dataset_id::text || '/' || job.version_id::text || '/[a-f0-9]{64}\.json\.gz$') then
    raise exception using errcode = '22023', message = 'snapshot path is not allowlisted';
  end if;

  if job.kind = 'mod1' then
    if not exists (select 1 from public.managed_dataset_versions v where v.id = job.version_id and v.dataset_id = job.dataset_id and v.status = 'publishing') then
      raise exception using errcode = 'P0001', message = 'publish version is not publishing';
    end if;
    update public.managed_dataset_versions set snapshot_path = p_snapshot_path, snapshot_sha256 = p_snapshot_sha256, snapshot_bytes = p_snapshot_bytes, snapshot_built_at = now() where id = job.version_id;
    update public.managed_dataset_versions set status = 'archived' where dataset_id = job.dataset_id and status = 'active' and id <> job.version_id;
    update public.managed_dataset_versions set status = 'active', published_at = now() where id = job.version_id;
    update public.managed_datasets set active_version_id = job.version_id, updated_at = now() where id = job.dataset_id;
    insert into public.managed_dataset_audit(dataset_id, version_id, action, actor_id, detail) values (job.dataset_id, job.version_id, 'publish', p_actor_id, jsonb_build_object('previous_version_id', previous_version_id, 'job_id', job.id));
  else
    if not exists (select 1 from public.mod2_site_versions v where v.id = job.version_id and v.dataset_id = job.dataset_id and v.status = 'publishing') then
      raise exception using errcode = 'P0001', message = 'publish version is not publishing';
    end if;
    update public.mod2_site_versions set snapshot_path = p_snapshot_path, snapshot_sha256 = p_snapshot_sha256, snapshot_bytes = p_snapshot_bytes, snapshot_built_at = now() where id = job.version_id;
    update public.mod2_site_versions set status = 'archived' where dataset_id = job.dataset_id and status = 'active' and id <> job.version_id;
    update public.mod2_site_versions set status = 'active', published_at = now() where id = job.version_id;
    update public.mod2_site_datasets set active_version_id = job.version_id, updated_at = now() where id = job.dataset_id;
    insert into public.mod2_site_audit(dataset_id, version_id, action, actor_id, detail) values (job.dataset_id, job.version_id, 'publish', p_actor_id, jsonb_build_object('previous_version_id', previous_version_id, 'job_id', job.id));
  end if;

  update public.dataset_publish_jobs set state = 'succeeded', lease_token = null, lease_until = null, updated_at = now(), error_code = null where id = job.id returning * into job;
  return job;
end;
$$;

create or replace function public.fail_publish(
  p_job_id uuid,
  p_lease_token uuid,
  p_error_code text,
  p_retryable boolean default true,
  p_actor_id uuid default null
)
returns public.dataset_publish_jobs
language plpgsql
security definer
set search_path = public
as $$
declare
  job public.dataset_publish_jobs;
  initial_job public.dataset_publish_jobs;
  next_status text := case when p_retryable then 'ready' else 'failed' end;
  actor uuid := coalesce(p_actor_id, (select actor_id from public.dataset_publish_jobs where id = p_job_id));
  version_updated boolean := false;
begin
  select * into initial_job from public.dataset_publish_jobs j where j.id = p_job_id;
  if not found then
    raise exception using errcode = 'P0001', message = 'publish lease is not valid';
  end if;
  -- Keep the same dataset -> version -> job order as claim/finalize.
  if initial_job.kind = 'mod1' then
    perform 1 from public.managed_datasets d where d.id = initial_job.dataset_id for update;
    perform 1 from public.managed_dataset_versions v where v.id = initial_job.version_id and v.dataset_id = initial_job.dataset_id for update;
  else
    perform 1 from public.mod2_site_datasets d where d.id = initial_job.dataset_id for update;
    perform 1 from public.mod2_site_versions v where v.id = initial_job.version_id and v.dataset_id = initial_job.dataset_id for update;
  end if;
  select * into job from public.dataset_publish_jobs j where j.id = p_job_id for update;
  if not found or job.kind <> initial_job.kind or job.dataset_id <> initial_job.dataset_id or job.version_id <> initial_job.version_id
     or job.state <> 'running' or job.lease_token is distinct from p_lease_token then
    raise exception using errcode = 'P0001', message = 'publish lease is not valid';
  end if;
  if job.kind = 'mod1' then
    update public.managed_dataset_versions set status = next_status, error_message = p_error_code where id = job.version_id and status = 'publishing';
    version_updated := found;
    insert into public.managed_dataset_audit(dataset_id, version_id, action, actor_id, detail) values (job.dataset_id, job.version_id, 'fail', actor, jsonb_build_object('error_code', p_error_code, 'retryable', p_retryable, 'job_id', job.id));
  else
    update public.mod2_site_versions set status = next_status, error_message = p_error_code where id = job.version_id and status = 'publishing';
    version_updated := found;
    insert into public.mod2_site_audit(dataset_id, version_id, action, actor_id, detail) values (job.dataset_id, job.version_id, 'fail', actor, jsonb_build_object('error_code', p_error_code, 'retryable', p_retryable, 'job_id', job.id));
  end if;
  if not version_updated then raise exception using errcode = 'P0001', message = 'publish version is not publishing'; end if;
  update public.dataset_publish_jobs set state = 'failed', error_code = p_error_code, lease_token = null, lease_until = null, updated_at = now() where id = job.id returning * into job;
  return job;
end;
$$;

create or replace function public.reclaim_publish_lease(p_lease_seconds integer default 900)
returns setof public.dataset_publish_jobs
language plpgsql
security definer
set search_path = public
as $$
declare
  job public.dataset_publish_jobs;
begin
  if p_lease_seconds < 1 or p_lease_seconds > 86400 then raise exception using errcode = '22023', message = 'invalid lease duration'; end if;
  for job in
    select * from public.dataset_publish_jobs j
    where j.state = 'running' and j.lease_until is not null and j.lease_until <= now()
    for update skip locked
  loop
    update public.dataset_publish_jobs
      set attempt = job.attempt + 1, lease_token = gen_random_uuid(), lease_until = now() + make_interval(secs => p_lease_seconds), updated_at = now()
      where id = job.id returning * into job;
    return next job;
  end loop;
end;
$$;

revoke all on function public.claim_publish(text, uuid, uuid, uuid, text, integer) from public, anon, authenticated;
revoke all on function public.finalize_publish(uuid, uuid, text, text, bigint, uuid) from public, anon, authenticated;
revoke all on function public.fail_publish(uuid, uuid, text, boolean, uuid) from public, anon, authenticated;
revoke all on function public.reclaim_publish_lease(integer) from public, anon, authenticated;
grant execute on function public.claim_publish(text, uuid, uuid, uuid, text, integer) to service_role;
grant execute on function public.finalize_publish(uuid, uuid, text, text, bigint, uuid) to service_role;
grant execute on function public.fail_publish(uuid, uuid, text, boolean, uuid) to service_role;
grant execute on function public.reclaim_publish_lease(integer) to service_role;

commit;
