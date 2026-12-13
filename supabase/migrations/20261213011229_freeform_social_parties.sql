create table if not exists ff_records.relationships (
  low uuid references auth.users on delete cascade,
  high uuid references auth.users on delete cascade,
  sender uuid not null,
  accepted boolean not null default false,
  primary key(low,high),
  check(low < high and sender in (low,high))
);
create index if not exists ff_relationship_high on ff_records.relationships(high);

create table if not exists ff_records.activity (
  rider uuid not null references auth.users on delete cascade,
  tab uuid not null,
  seen timestamptz not null default now(),
  detail jsonb not null,
  primary key(rider,tab)
);
create index if not exists ff_activity_seen on ff_records.activity(seen);
create table if not exists ff_records.parties (
  id uuid primary key default gen_random_uuid(),
  leader uuid not null references auth.users on delete cascade
);
create table if not exists ff_records.party_members (
  rider uuid primary key references auth.users on delete cascade,
  party uuid not null references ff_records.parties on delete cascade,
  joined timestamptz not null default now()
);
create index if not exists ff_party_members_party on ff_records.party_members(party);
create table if not exists ff_records.invitations (
  id uuid primary key default gen_random_uuid(),
  sender uuid not null references auth.users on delete cascade,
  recipient uuid not null references auth.users on delete cascade,
  tab uuid,
  party uuid references ff_records.parties on delete cascade,
  activity jsonb,
  expires timestamptz not null default now() + interval '5 minutes',
  unique(sender,recipient,tab),
  unique(party,recipient),
  check(sender <> recipient),
  check((party is not null and tab is null) or (party is null and tab is not null))
);
create index if not exists ff_invitations_recipient on ff_records.invitations(recipient);
create table if not exists ff_records.social_limits (
  rider uuid primary key references auth.users on delete cascade,
  tokens double precision not null,
  updated timestamptz not null
);
create table if not exists public.ff_social_changes (
  rider uuid primary key references auth.users on delete cascade,
  revision bigint not null default 1
);
alter table public.ff_social_changes enable row level security;
revoke all on public.ff_social_changes from public, anon, authenticated;
grant select on public.ff_social_changes to authenticated;
drop policy if exists own_social_changes on public.ff_social_changes;
create policy own_social_changes on public.ff_social_changes for select to authenticated using (rider=(select auth.uid()));
do $$
begin
  if exists(select 1 from pg_publication where pubname='supabase_realtime')
      and not exists(select 1 from pg_publication_tables where pubname='supabase_realtime'
        and schemaname='public' and tablename='ff_social_changes') then
    alter publication supabase_realtime add table public.ff_social_changes;
  end if;
end $$;

create or replace function ff_records.signal(riders uuid[])
returns void language sql set search_path='' as $$
  insert into public.ff_social_changes as c(rider)
    select distinct rider from unnest(riders) rider where rider is not null order by rider
  on conflict(rider) do update set revision=c.revision+1;
$$;

create or replace function ff_records.social(p_action text, p_data jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  me uuid := auth.uid();
  other uuid;
  live_tab uuid;
  pair ff_records.relationships;
  crew ff_records.parties;
  invite ff_records.invitations;
  previous jsonb;
  info jsonb;
  party_id uuid;
  affected uuid[];
  budget double precision;
begin
  if me is null then raise exception 'Sign in to use Social.'; end if;
  if octet_length(p_data::text)>4096 then raise exception 'Social request is too large.'; end if;
  select p.* into crew from ff_records.parties p join ff_records.party_members m on m.party=p.id where m.rider=me;
  party_id := crew.id;
  if p_action='state' then
    return jsonb_build_object(
      'relationships',coalesce((select jsonb_agg(jsonb_build_object(
        'profile',p.profile, 'status',case when f.accepted then 'friend'
          when f.sender=me then 'outgoing' else 'incoming' end,'presence',a.detail))
        from ff_records.relationships f join ff_records.riders p on p.user_id=case when f.low=me then f.high else f.low end
        left join lateral (select detail - 'code' - 'peer' as detail from ff_records.activity
          where rider=p.user_id and seen>now()-interval '90 seconds' order by seen desc limit 1) a on f.accepted
        where me in(f.low,f.high)),'[]'::jsonb),
      'party',case when crew.id is not null then jsonb_build_object('leader',crew.leader,
        'members',(select jsonb_agg(p.profile order by m.joined) from ff_records.party_members m
          join ff_records.riders p on p.user_id=m.rider where m.party=crew.id),
        'activity',(select detail-'code'-'peer' from ff_records.activity where rider=crew.leader
           and seen>now()-interval '90 seconds' order by seen desc limit 1)) end,
      'invitations',coalesce((select jsonb_agg(jsonb_build_object('id',i.id,'from',p.profile,'party',i.party is not null,
         'activity',i.activity-'code'-'peer','expires',i.expires) order by i.expires desc)
         from ff_records.invitations i join ff_records.riders p on p.user_id=i.sender
         where i.recipient=me and i.expires>now()),'[]'::jsonb));
  end if;
  if p_action='search' then
    return coalesce((select jsonb_agg(profiles.profile) from (
      select profile from ff_records.riders where user_id<>me
        and length(trim(p_data->>'query')) between 2 and 24
        and strpos(lower(profile->>'name'),lower(trim(p_data->>'query')))>0
      order by lower(profile->>'name'),user_id limit 20) profiles),'[]'::jsonb);
  end if;

  if p_action='roster' then
    select detail into info from ff_records.activity where rider=me and tab=(p_data->>'tab')::uuid
      and seen>now()-interval '90 seconds';
    if info->>'code' is null then return '[]'::jsonb; end if;
    return coalesce((select jsonb_agg(jsonb_build_object('peer',a.detail->>'peer','profile',r.profile))
      from ff_records.activity a join ff_records.riders r on r.user_id=a.rider
      where a.rider<>me and a.seen>now()-interval '90 seconds' and a.detail->>'code'=info->>'code'
        and (p_data->'peers') ? (a.detail->>'peer')),'[]'::jsonb);
  end if;

  -- Serialize changes and share rate budgets across tabs, so parallel retries cannot create duplicates.
  perform pg_advisory_xact_lock(1704120301);
  if p_action not in ('presence','offline') then
    insert into ff_records.social_limits as l(rider,tokens,updated)
      values(me,19,now()) on conflict(rider) do update set
      tokens=least(20,l.tokens+extract(epoch from now()-l.updated)/3)-1,updated=now()
      returning tokens into budget;
    if budget<0 then raise exception 'Too many social requests. Try again in a few seconds.'; end if;
  end if;
  select p.* into crew from ff_records.parties p join ff_records.party_members m on m.party=p.id where m.rider=me;
  party_id := crew.id;
  if p_action in ('presence','offline') then
    live_tab := (p_data->>'tab')::uuid;
    select detail into previous from ff_records.activity where rider=me and tab=live_tab;
    delete from ff_records.activity where rider=me and seen<now()-interval '90 seconds';
    if p_action='offline' then
      delete from ff_records.activity where rider=me and tab=live_tab;
    else
      if not exists(select 1 from ff_records.activity where rider=me and tab=live_tab)
        and (select count(*) from ff_records.activity where rider=me)>=8 then
        raise exception 'Too many open Freeform tabs.';
      end if;
      -- One connection id can be associated with only one active account within a room.
      info:=p_data->'activity';
      if (jsonb_typeof(info)='object' and info->>'sport' in ('bike','ski','snowboard') and
        info->>'phase' in ('menu','riding','adventure','multiplayer','contest') and
        (info->>'code' is null or (info->>'code' ~ '^[A-Za-z0-9_-]{8,180}$'
           and info->>'peer' ~ '^[A-Za-z0-9_-]{1,100}$'
           and info->>'kind' in ('private','public') and info->>'release'='freeform-social-1'
           and info->>'count' ~ '^[1-8]$'))) is not true then
        raise exception 'Invalid activity.';
      end if;
      select coalesce(jsonb_object_agg(key,value),'{}') into info from jsonb_each(info)
        where key in ('sport','phase','mountain','mode','format','round','rounds','code',
                      'peer','kind','release','count','joinable','mapId');
      if info->>'code' is not null and exists(
        select 1 from ff_records.activity a where a.rider<>me and a.seen>now()-interval '90 seconds'
        and a.detail->>'code'=info->>'code' and a.detail->>'peer'=info->>'peer'
      ) then raise exception 'That room connection is already registered.'; end if;
      insert into ff_records.activity(rider,tab,detail) values(me,live_tab,info)
        on conflict(rider,tab) do update set detail=excluded.detail,seen=now();
    end if;
    if previous is distinct from info then
      select array_agg(rider) into affected from (
        select case when f.low=me then f.high else f.low end rider from ff_records.relationships f
          where f.accepted and me in(f.low,f.high)
        union select rider from ff_records.party_members where party=party_id) t;
      perform ff_records.signal(affected);
    end if;
    return '{}'::jsonb;
  end if;

  if p_action in ('invite_accept','invite_decline') then
    select * into invite from ff_records.invitations where id=(p_data->>'id')::uuid
       and recipient=me and expires>now();
    if not found then raise exception 'This invitation has expired.'; end if;
    if p_action='invite_decline' then
      delete from ff_records.invitations where id=invite.id;
    elsif invite.party is not null then
      if party_id is not null and party_id<>invite.party then raise exception 'Leave your current party first.'; end if;
      if not exists(select 1 from ff_records.parties where id=invite.party and leader=invite.sender) then
        raise exception 'The party leader has changed.';
      end if;
      if party_id is null and (select count(*) from ff_records.party_members where party=invite.party)>=8 then
        raise exception 'The party is full.';
      end if;
      insert into ff_records.party_members(rider,party) values(me,invite.party) on conflict(rider) do nothing;
      delete from ff_records.invitations where id=invite.id;
      select array_agg(rider) into affected from ff_records.party_members where party=invite.party;
    else
      if not exists(select 1 from ff_records.relationships where accepted
          and low=least(me,invite.sender) and high=greatest(me,invite.sender))
         and not exists(select 1 from ff_records.party_members where party=party_id and rider=invite.sender) then
        raise exception 'This invitation is no longer available.';
      end if;
      select detail into info from ff_records.activity where rider=invite.sender and tab=invite.tab
        and seen>now()-interval '90 seconds' and detail->>'code'=invite.activity->>'code'
        and detail->>'peer'=invite.activity->>'peer';
      if info is null then raise exception 'The host left this room.'; end if;
      if info->>'joinable' is distinct from 'true' then raise exception 'The room is full or the contest has started.'; end if;
      -- Retain a valid invite during connection so a failed attempt can be retried.
      return info;
    end if;
    perform ff_records.signal(coalesce(affected,'{}') || array[me,invite.sender]);
    return '{}'::jsonb;
  end if;
  if p_action='invite_complete' then
    delete from ff_records.invitations where recipient=me and id=(p_data->>'id')::uuid;
    perform ff_records.signal(array[me]);
    return '{}'::jsonb;
  end if;

  other := (p_data->>'rider')::uuid;
  if other=me then raise exception 'Select another rider.'; end if;
  if other is not null then
    select * into pair from ff_records.relationships where low=least(me,other) and high=greatest(me,other);
  end if;
  if p_action='request' then
    if other is null or not exists(select 1 from ff_records.riders where user_id=other) then raise exception 'Rider unavailable.'; end if;
    if pair.low is null and (select count(*) from ff_records.relationships where me in(low,high))>=200 then
      raise exception 'Your friends and requests list is full.';
    end if;
    if pair.low is null and (select count(*) from ff_records.relationships where other in(low,high))>=200 then
      raise exception 'This rider cannot receive more requests.';
    end if;
    insert into ff_records.relationships(low,high,sender) values(least(me,other),greatest(me,other),me)
      on conflict(low,high) do nothing;
  elsif p_action='accept' then
    update ff_records.relationships set accepted=true where low=pair.low and high=pair.high and sender=other and not accepted;
  elsif p_action in ('decline','cancel','remove') then
    delete from ff_records.relationships where low=pair.low and high=pair.high and
      ((p_action='decline' and not accepted and sender=other) or
      (p_action='cancel' and not accepted and sender=me) or (p_action='remove' and accepted));
    if p_action='remove' and pair.accepted then
      delete from ff_records.invitations where (sender=me and recipient=other) or (sender=other and recipient=me);
    end if;
  elsif p_action='join' then
    select detail into info from ff_records.activity where rider=other and seen>now()-interval '90 seconds'
      and detail->>'joinable'='true' and (detail->>'kind'='public' or
        (party_id is not null and exists(select 1 from ff_records.party_members where party=party_id and rider=other)))
      order by seen desc limit 1;
    if info is null or not (coalesce(pair.accepted,false) or
      exists(select 1 from ff_records.party_members where party=party_id and rider=other)) then
      raise exception 'This rider has no room available to join.';
    end if;
    return info;
  elsif p_action='invite' then
    if other is null or not (coalesce(pair.accepted,false) or
      exists(select 1 from ff_records.party_members where party=party_id and rider=other)) then
      raise exception 'Invite a friend or party member.';
    end if;
    live_tab := (p_data->>'tab')::uuid;
    select detail into info from ff_records.activity where rider=me and tab=live_tab and seen>now()-interval '90 seconds';
    if info->>'joinable' is distinct from 'true' then raise exception 'Open an available room or contest lobby first.'; end if;
    delete from ff_records.invitations where sender=me and expires<=now();
    insert into ff_records.invitations(sender,recipient,tab,activity) values(me,other,live_tab,info)
      on conflict(sender,recipient,tab) do update set activity=excluded.activity,expires=excluded.expires
      where ff_records.invitations.activity->>'code' is distinct from excluded.activity->>'code';
  elsif p_action='party_launch' then
    if crew.leader is distinct from me then raise exception 'Only the party leader can invite the party.'; end if;
    live_tab := (p_data->>'tab')::uuid;
    select detail into info from ff_records.activity where rider=me and tab=live_tab and seen>now()-interval '90 seconds';
    if info->>'joinable' is distinct from 'true' then raise exception 'Open an available room or contest lobby first.'; end if;
    delete from ff_records.invitations where sender=me and expires<=now();
    insert into ff_records.invitations(sender,recipient,tab,activity)
      select me,rider,live_tab,info from ff_records.party_members where party=party_id and rider<>me
      on conflict(sender,recipient,tab) do update set activity=excluded.activity,expires=excluded.expires
      where ff_records.invitations.activity->>'code' is distinct from excluded.activity->>'code';
  elsif p_action='party_create' then
    if crew.id is null then
      insert into ff_records.parties(leader) values(me) returning id into party_id;
      insert into ff_records.party_members(rider,party) values(me,party_id);
    end if;
  elsif p_action='party_invite' then
    if crew.leader is distinct from me or pair.accepted is distinct from true then
      raise exception 'Only the leader can invite a friend into the party.';
    end if;
    if exists(select 1 from ff_records.party_members where party=party_id and rider=other) then
      raise exception 'This rider is already in your party.';
    end if;
    delete from ff_records.invitations where party=party_id and expires<=now();
    insert into ff_records.invitations(sender,recipient,party) values(me,other,party_id)
      on conflict(party,recipient) do update set sender=excluded.sender,expires=excluded.expires
      where ff_records.invitations.sender<>me;
  elsif p_action in ('party_leave','party_remove','party_transfer') then
    if crew.id is null or (p_action<>'party_leave' and crew.leader<>me) then
      raise exception 'Only the party leader can manage other riders.';
    end if;
    if p_action<>'party_leave' and not exists(select 1 from ff_records.party_members where party=party_id and rider=other) then
      raise exception 'That rider is not in your party.';
    end if;
    if p_action='party_transfer' then
      update ff_records.parties set leader=other where id=crew.id;
    else
      delete from ff_records.party_members where party=party_id and rider=case when p_action='party_leave' then me else other end;
      if crew.leader=me and p_action='party_leave' then
        select rider into other from ff_records.party_members where party=party_id order by joined,rider limit 1;
        if other is null then delete from ff_records.parties where id=crew.id;
        else update ff_records.parties set leader=other where id=crew.id; end if;
      end if;
    end if;
  else raise exception 'Unknown social action.';
  end if;
  select array_agg(rider) into affected from ff_records.party_members where party=party_id;
  perform ff_records.signal(coalesce(affected,'{}') || array[me,other]);
  return '{}'::jsonb;
end $$;

revoke all on function ff_records.social(text,jsonb), ff_records.signal(uuid[]) from public, anon, authenticated;
grant execute on function ff_records.social(text,jsonb) to authenticated;
create or replace function public.ff_social(p_action text, p_data jsonb default '{}'::jsonb)
returns jsonb language sql security invoker set search_path='' as $$
  select ff_records.social(p_action,p_data);
$$;
revoke all on function public.ff_social(text,jsonb) from public, anon, authenticated;
grant execute on function public.ff_social(text,jsonb) to authenticated;
notify pgrst, 'reload schema';
