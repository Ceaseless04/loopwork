create table jobs (
  run_id uuid primary key references runs,
  state text not null,
  attempts int not null default 0,
  lease_owner text, lease_expires_at timestamptz,
  available_at timestamptz not null default now(),
  cancel_requested boolean not null default false
);
create index jobs_claim on jobs (available_at) where state in ('queued','leased');
create table workers (worker_id text primary key, pid int, host text, started_at timestamptz not null,
                      heartbeat_at timestamptz not null);
