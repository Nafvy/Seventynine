create table applicants (
  id bigint generated always as identity primary key,
  tiktok text not null,
  whatsapp text not null,
  status text not null default 'pending' check (status in ('pending','accepted','reapply','declined')),
  created_at timestamptz not null default now()
);
-- RLS aktif tanpa policy: hanya server (service key) yang bisa baca/tulis
alter table applicants enable row level security;
