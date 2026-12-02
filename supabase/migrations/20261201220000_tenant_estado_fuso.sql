-- Estado (UF) da empresa: define o fuso horário usado para "hoje" nos modais, na IARA e nos avisos.
-- Vazio = usa o fuso do aparelho (app) ou Brasília (servidor).
alter table public.tenants add column if not exists estado text;
alter table public.tenants drop constraint if exists tenants_estado_uf;
alter table public.tenants add constraint tenants_estado_uf
  check (estado is null or estado in ('AC','AL','AM','AP','BA','CE','DF','ES','GO','MA','MG','MS','MT','PA','PB','PE','PI','PR','RJ','RN','RO','RR','RS','SC','SE','SP','TO'));
