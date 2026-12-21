-- MOD2 admin snapshot metadata (additive only).
alter table public.mod2_site_versions
  add column if not exists snapshot_admin_path text,
  add column if not exists snapshot_admin_sha256 text,
  add column if not exists snapshot_admin_bytes bigint,
  add column if not exists snapshot_admin_built_at timestamptz;

-- Reassert both MOD2 snapshot contracts with explicit NULL rejection in the complete branch.
alter table public.mod2_site_versions
  drop constraint if exists mod2_site_versions_snapshot_metadata_check;
alter table public.mod2_site_versions
  add constraint mod2_site_versions_snapshot_metadata_check check (
    (snapshot_path is null and snapshot_sha256 is null and snapshot_bytes is null and snapshot_built_at is null)
    or (snapshot_path is not null
      and snapshot_sha256 is not null
      and snapshot_sha256 ~ '^[a-f0-9]{64}$'
      and snapshot_bytes is not null
      and snapshot_bytes > 0
      and snapshot_built_at is not null)
  );

alter table public.mod2_site_versions
  drop constraint if exists mod2_site_versions_snapshot_admin_metadata_check;
alter table public.mod2_site_versions
  add constraint mod2_site_versions_snapshot_admin_metadata_check check (
    (snapshot_admin_path is null and snapshot_admin_sha256 is null and snapshot_admin_bytes is null and snapshot_admin_built_at is null)
    or (snapshot_admin_path is not null
      and snapshot_admin_sha256 is not null
      and snapshot_admin_sha256 ~ '^[a-f0-9]{64}$'
      and snapshot_admin_bytes is not null
      and snapshot_admin_bytes > 0
      and snapshot_admin_built_at is not null)
  );

comment on column public.mod2_site_versions.snapshot_admin_path is 'Admin MOD2 snapshot object path';
comment on column public.mod2_site_versions.snapshot_admin_sha256 is 'Admin MOD2 snapshot compressed-byte SHA-256';
comment on column public.mod2_site_versions.snapshot_admin_bytes is 'Admin MOD2 snapshot compressed byte count';
comment on column public.mod2_site_versions.snapshot_admin_built_at is 'Admin MOD2 snapshot build timestamp';
comment on constraint mod2_site_versions_snapshot_admin_metadata_check on public.mod2_site_versions is 'Admin snapshot metadata is all-null or complete';
