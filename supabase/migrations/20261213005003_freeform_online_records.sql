-- Freeform career API for Supabase. Apply as the project database owner.
-- Accounts own their event streams. Only derived records and rider cards are public.
create schema if not exists ff_records;
revoke all on schema ff_records from public, anon, authenticated;

create table if not exists ff_records.riders (
  user_id uuid primary key references auth.users(id) on delete cascade,
  profile jsonb not null
);

create table if not exists public.ff_career_events (
  user_id uuid not null references ff_records.riders(user_id) on delete cascade,
  event_sequence bigint generated always as identity primary key,
  kind text not null check (kind in ('run', 'session', 'contest')),
  event_id text not null check (event_id ~ '^[A-Za-z0-9_.:/-]{1,180}$'),
  data jsonb not null,
  unique (user_id, kind, event_id)
);
create index if not exists ff_career_pull on public.ff_career_events(user_id, event_sequence);
create index if not exists ff_career_filter on public.ff_career_events
  (kind, (data->>'mapVersion'), (data->>'scoringVersion'), (data->>'sport'));

create table if not exists public.ff_career_friends (
  user_id uuid not null references ff_records.riders(user_id) on delete cascade,
  friend_id uuid not null references ff_records.riders(user_id) on delete cascade,
  primary key (user_id, friend_id),
  check (user_id <> friend_id)
);

create index if not exists ff_career_friend_lookup on public.ff_career_friends(friend_id);

alter table ff_records.riders enable row level security;
alter table public.ff_career_events enable row level security;
alter table public.ff_career_friends enable row level security;
revoke all on ff_records.riders, public.ff_career_events, public.ff_career_friends
  from public, anon, authenticated;
grant select (data, kind, event_sequence) on public.ff_career_events to authenticated;
grant select (friend_id) on public.ff_career_friends to authenticated;
drop policy if exists read_own_rider on ff_records.riders;
create policy read_own_rider on ff_records.riders for select to authenticated
  using (user_id = (select auth.uid()));
drop policy if exists read_own_events on public.ff_career_events;
create policy read_own_events on public.ff_career_events for select to authenticated
  using (user_id = (select auth.uid()));
drop policy if exists read_own_friends on public.ff_career_friends;
create policy read_own_friends on public.ff_career_friends for select to authenticated
  using (user_id = (select auth.uid()));

create or replace function ff_records.profile(p_profile jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare
  rider uuid := auth.uid();
  card jsonb;
begin
  if rider is null then raise exception 'Sign in to sync your profile.'; end if;
  if jsonb_typeof(p_profile) is distinct from 'object' or octet_length(p_profile::text) > 16384 then
    raise exception 'Invalid rider profile.';
  end if;
  card := jsonb_build_object(
    'accountId', rider, 'name', coalesce(nullif(left(trim(p_profile->>'name'),24),''),'Rider'),
    'sport', case when p_profile->>'sport' in ('ski','snowboard') then p_profile->>'sport' else 'bike' end,
    'avatarColor', case when p_profile->>'avatarColor' ~ '^#[0-9a-fA-F]{6}$'
                        then p_profile->>'avatarColor' else '#b9ed79' end,
    'stance', case when p_profile->>'stance' = 'goofy' then 'goofy' else 'regular' end
  );
  -- Include only game appearance/progression fields. Never return the submitted object wholesale.
  card := card || coalesce((
    select jsonb_object_agg(key, value) from jsonb_each(p_profile)
    where key in ('loadout','outfit','progression') and jsonb_typeof(value) = 'object'
  ), '{}'::jsonb);
  insert into ff_records.riders as r (user_id,profile) values (rider,card)
    on conflict (user_id) do update set profile = excluded.profile
    where r.profile is distinct from excluded.profile;
end $$;

create or replace function ff_records.set_friends(p_users uuid[])
returns void language plpgsql security definer set search_path = '' as $$
declare
  rider uuid := auth.uid();
begin
  if rider is null or p_users is null or cardinality(p_users) > 200 then
    raise exception 'Invalid friend list.';
  end if;
  perform 1 from ff_records.riders where user_id = rider for update;
  delete from public.ff_career_friends where user_id = rider;
  insert into public.ff_career_friends(user_id,friend_id)
    select rider,user_id from ff_records.riders where user_id = any(p_users) and user_id <> rider;
end $$;

create or replace function ff_records.submit(p_event jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare
  rider uuid := auth.uid();
  event_type text := p_event->>'type';
  event_time numeric := (p_event->>'at')::numeric;
begin
  if rider is null then raise exception 'Sign in to submit a record.'; end if;
  if (octet_length(p_event::text) <= 262144
      and jsonb_typeof(p_event->'at')='number'
      and event_time between 1 and extract(epoch from now() + interval '1 day') * 1000
      and p_event->>'sport' in ('bike','ski','snowboard')
      and p_event->>'mode' in ('park','snowpark','adventure','infinite','classic')
      and p_event->>'scope' in ('solo','multiplayer','contest')
      and length(p_event->>'mapId') between 1 and 80
      and length(p_event->>'mapVersion') between 1 and 64
      and length(p_event->>'scoringVersion') between 1 and 64
      and case event_type
        when 'run' then jsonb_typeof(p_event->'metrics') = 'object'
          and jsonb_typeof(p_event->'totals') = 'object'
          and jsonb_typeof(coalesce(p_event->'periodRecords','[]')) = 'array'
        when 'session' then p_event->>'scope' = 'multiplayer' and jsonb_typeof(p_event->'mapIds') = 'array'
        when 'contest' then p_event->>'scope' = 'contest' and jsonb_array_length(p_event->'participants') between 1 and 8
        else false end) is not true then
    raise exception 'Invalid career event.';
  end if;

  -- Serialize this rider's submissions before allocating the cursor, including concurrent devices.
  perform 1 from ff_records.riders where user_id = rider for update;
  insert into public.ff_career_events(user_id,kind,event_id,data)
    values (rider,event_type,p_event->>'id',p_event)
    on conflict (user_id,kind,event_id) do nothing;
end $$;

-- Treat every submitted score as unverified. Do not cast arbitrary text in shared queries.
create or replace function ff_records.amount(input jsonb)
returns numeric language sql immutable parallel safe set search_path = '' as $$
  select case when jsonb_typeof(input) = 'number' then
    case when input::numeric between 0 and 1000000000 then input::numeric end
  end;
$$;

create or replace view ff_records.runs with (security_invoker = true) as
select e.user_id, e.event_sequence, e.data, candidate.metric, candidate.value,
       candidate.played_at, candidate.caption
from public.ff_career_events e
cross join lateral (
  select m.key as metric, ff_records.amount(m.value) as value,
         -- The game captures the finish time just before computing final metrics.
         least(e.data->'metricTimes'->m.key, e.data->'at') as played_at,
         left(e.data->'metricNames'->>m.key,180) as caption
  from jsonb_each(case when e.kind='run' then e.data->'metrics' end) m
  union all
  -- One run can span a UTC day boundary and contain a second period best.
  select x->>'metric', ff_records.amount(x->'value'), x->'at', left(x->>'name',180)
  from jsonb_array_elements(case when e.kind='run' then e.data->'periodRecords' end) x
) candidate
where e.kind='run' and candidate.value > 0
  and jsonb_typeof(candidate.played_at)='number'
  and candidate.played_at between '1'::jsonb and (e.data->'at')
  and (candidate.metric not in ('completionTime','runScore','crashFreeScore','tricksInRun')
       or e.data->'completed'='true'::jsonb)
  and candidate.value <= case candidate.metric
    when 'completionTime' then 86400 when 'airtime' then 180 when 'jumpDistance' then 5000
    when 'maxSpeed' then 180 when 'tricksInRun' then 100000 when 'chainLength' then 256
    when 'rotation' then 20000 when 'railDistance' then 10000 when 'uniqueDistance' then 10000000
    when 'descent' then 1000000 when 'airTricks' then 128 when 'spinDegrees' then 20000
    when 'flipCount' then 64 when 'grabDuration' then 180 when 'railSwaps' then 128
    when 'butterDuration' then 1800 else 1000000000 end
  and candidate.metric in ('runScore','completionTime','trickScore','comboScore','chainLength',
    'airtime','jumpDistance','maxSpeed','tricksInRun','rotation','crashFreeScore','railDistance',
    'railComboScore','uniqueDistance','descent','sessionScore','airTricks','spinDegrees','flipCount',
    'corkScore','grabDuration','railTransferScore','railSwaps','butterDuration','landingScore');

-- Return one entry per rider. Search and pagination keep the rider's original rank.
create or replace function ff_records.rankings(p_filter jsonb)
returns jsonb language sql stable security definer set search_path = '' as $$
with options as (
  select coalesce(p_filter->>'metric','runScore') as metric,
         coalesce(p_filter->>'category','global') as category,
         coalesce(p_filter->>'sport','all') as sport,
         coalesce(p_filter->>'scope','solo') as scope,
         coalesce(p_filter->>'mapVersion','freeform-1.0.0') as map_version,
         coalesce(p_filter->>'scoringVersion','freeform-arcade-100') as scoring_version,
         to_jsonb(case when p_filter->>'period' in ('today','week','month') then
           1000 * extract(epoch from date_trunc(
             case when p_filter->>'period'='today' then 'day' else p_filter->>'period' end,
             now() at time zone 'UTC'))
           else 0 end) as since
), candidates as (
  select user_id,event_sequence,data,value,played_at,caption
    from ff_records.runs r cross join options o
    where o.category not in ('multiplayer','contests') and r.metric = o.metric
  union all
  select user_id,event_sequence,data,null::numeric,data->'at',null::text
    from public.ff_career_events e cross join options o
    where (o.category='multiplayer' and e.kind='session')
       or (o.category='contests' and e.kind='contest')
), eligible as (
  select c.*,o.metric,o.category
  from candidates c cross join options o
  where c.played_at >= o.since and c.played_at <= to_jsonb(extract(epoch from now())*1000)
    and data->>'mapVersion' = o.map_version and data->>'scoringVersion' = o.scoring_version
    and (o.scope='all' or data->>'scope'=o.scope)
    and (o.sport='all' or data->>'sport'=o.sport or
         (o.sport='combined' and data->>'sport' in ('ski','snowboard')))
    and (coalesce(p_filter->>'mode','all')='all' or data->>'mode'=p_filter->>'mode')
    and (coalesce(p_filter->>'mapId','all')='all' or data->>'mapId'=p_filter->>'mapId')
    and (coalesce(p_filter->>'format','all')='all' or data->>'format'=p_filter->>'format')
    and (o.category <> 'friends' or c.user_id=auth.uid() or (p_filter->'friends') ? c.user_id::text)
), best as (
  select distinct on (user_id) user_id, metric, value, played_at, caption, data
    from eligible where value is not null
    order by user_id, case when metric='completionTime' then value else -value end,
             played_at, event_sequence
), sessions as (
  select user_id, metric, to_jsonb(max(played_at::numeric)) as played_at,
         case metric
           when 'multiplayerSessions' then count(*)
           when 'multiplayerScore' then sum(ff_records.amount(data->'score'))
           when 'multiplayerPlaytime' then sum(ff_records.amount(data->'playtime'))
           when 'multiplayerBestSession' then max(ff_records.amount(data->'score'))
           when 'multiplayerBestTrick' then max(ff_records.amount(data->'trickScore'))
           when 'multiplayerBestCombo' then max(ff_records.amount(data->'comboScore'))
         end as value
    from eligible where category='multiplayer' group by user_id,metric
), matches as (
  select *, data->>'won'='true' as won,
    count(*) filter (where data->>'won' is distinct from 'true')
      over (partition by user_id order by played_at,event_sequence) as loss_count
  from eligible where category='contests'
), contests as (
  select user_id, metric, to_jsonb(max(played_at::numeric)) as played_at,
         case metric
           when 'contestPlayed' then count(*)
           when 'contestWins' then count(*) filter (where won)
           when 'contestWinPercentage' then 100.0 * count(*) filter (where won) / count(*)
           when 'contestPodiums' then count(*) filter (where data->>'dnf'='false' and data->>'rank' in ('1','2','3'))
           when 'contestBestRun' then max(ff_records.amount(data->'bestRun'))
           when 'contestBestTotal' then max(ff_records.amount(data->'score'))
           when 'contestAverageScore' then avg(ff_records.amount(data->'score'))
           when 'contestLongestStreak' then max(streak)
           when 'contestLargestMargin' then max(ff_records.amount(data->'winningMargin'))
           when 'contestRoundWins' then sum(ff_records.amount(data->'roundWins'))
           when 'contestRematchWins' then count(*) filter (where won and data->>'rematch'='true')
           when 'contestTeamWins' then count(*) filter (where won and data->>'team' is not null)
           when 'contest1v1Wins' then count(*) filter (where won and data->>'team' is null and jsonb_array_length(data->'participants')=2)
           when 'contestThreePlayerWins' then count(*) filter (where won and data->>'team' is null and jsonb_array_length(data->'participants')=3)
           when 'contestFourPlayerWins' then count(*) filter (where won and data->>'team' is null and jsonb_array_length(data->'participants')=4)
         end as value
    from (select *, count(*) filter (where won) over (partition by user_id,loss_count) as streak from matches) streaks
    group by user_id,metric
), scores as (
  select user_id,metric,value,played_at,caption,data from best
  union all
  select user_id,metric,value,played_at,null,null from sessions
  union all
  select user_id,metric,value,played_at,null,null from contests
), ranked as (
  select s.*, r.profile,
    row_number() over (order by case when metric='completionTime' then value else -value end,
                                played_at, user_id) as position
  from scores s join ff_records.riders r using (user_id) where value is not null
), entries as (
  select user_id, position, profile->>'name' as rider_name,
    jsonb_build_object(
      'rank',position,'accountId',user_id,'playerName',profile->>'name',
      'avatarColor',profile->>'avatarColor','sport',coalesce(data->>'sport',p_filter->>'sport'),
      'metric',metric,'value',value,'at',played_at,'name',caption,
      'mapId',coalesce(data->>'mapId',p_filter->>'mapId'),
      'mapName',coalesce(left(data->>'mapName',80),nullif(p_filter->>'mapId','all'),'All destinations'),
      'mode',coalesce(data->>'mode',p_filter->>'mode')
    ) as entry
  from ranked
), results as (
  select * from entries
  where strpos(lower(rider_name),lower(coalesce(left(p_filter->>'search',32),''))) > 0
), page as (
  select * from results order by position
  limit greatest(1,least(coalesce((p_filter->>'limit')::int,20),100))
  offset greatest(0,least(coalesce((p_filter->>'offset')::int,0),100000))
)
select jsonb_build_object(
  'rows',coalesce((select jsonb_agg(entry order by position) from page),'[]'::jsonb),
  'total',(select count(*) from results),
  'self',(select entry from entries where user_id=auth.uid())
);
$$;

create or replace function ff_records.player(p_user uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
with events as (
  select kind, data from public.ff_career_events where user_id=p_user
), sums as (
  select data->>'sport' as sport, stat.key, sum(ff_records.amount(stat.value)) as total
  from events cross join lateral jsonb_each(case when kind='run' then data->'totals' end) stat
  where stat.key in ('score','runs','completedRuns','tricks','distance','airtime','playtime','crashes','landings','grinds')
  group by grouping sets ((data->>'sport', stat.key), (stat.key))
), totals as (
  select sport,jsonb_object_agg(key,total) as values from sums group by sport
), personal as (
  select distinct on (metric,data->>'mapVersion',data->>'scoringVersion')
    metric,value,caption,data,played_at
  from ff_records.runs where user_id=p_user
  order by metric,data->>'mapVersion',data->>'scoringVersion',
           case when metric='completionTime' then value else -value end,played_at
), matches as (
  select data, count(*) filter (where data->>'won' is distinct from 'true')
         over (order by data->'at',data->>'id') as loss_count
  from events where kind='contest'
), recent as (
  select data from matches order by data->'at' desc limit 8
)
select r.profile || jsonb_build_object(
  'career',coalesce((select values from totals where sport is null),'{}'),
  'perSport',(select jsonb_object_agg(sport,values) from totals where sport is not null),
  'favoriteMountain',(select data->>'mapId' from events where kind='run'
    group by data->>'mapId' order by sum(ff_records.amount(data->'totals'->'playtime')) desc limit 1),
  'mostPlayedSport',(select sport from sums where sport is not null and key='playtime' order by total desc limit 1),
  'records',coalesce((select jsonb_agg(jsonb_build_object(
    'metric',metric,'value',value,'name',caption,'mapName',left(data->>'mapName',80),
    'mapVersion',data->>'mapVersion','scoringVersion',data->>'scoringVersion',
    'at',played_at,'sport',data->>'sport') order by played_at desc) from personal),'[]'),
  'multiplayer',(select jsonb_build_object(
    'sessions',count(*),'bestSession',coalesce(max(ff_records.amount(data->'score')),0),
    'playtime',coalesce(sum(ff_records.amount(data->'playtime')),0)) from events where kind='session'),
  'contests',(select jsonb_build_object(
    'played',count(*),'won',count(*) filter (where data->>'won'='true'),
    'lost',count(*) filter (where data->>'lost'='true'),
    'podiums',count(*) filter (where data->>'dnf'='false' and data->>'rank' in ('1','2','3')),
    'longestStreak',coalesce(max(streak),0),'roundWins',coalesce(sum(ff_records.amount(data->'roundWins')),0))
    from (select data,count(*) filter (where data->>'won'='true') over (partition by loss_count) as streak from matches) streaks),
  'recentContests',coalesce((select jsonb_agg(jsonb_build_object(
    'at',data->'at','sport',data->>'sport','mapName',left(data->>'mapName',80),
    'format',left(data->>'format',20),'dnf',data->'dnf','outcome',data->>'outcome',
    'won',data->'won','score',ff_records.amount(data->'score'),'rank',ff_records.amount(data->'rank')
  ) order by data->'at' desc) from recent),'[]')
) from ff_records.riders r where r.user_id=p_user;
$$;

-- The exposed RPC layer runs as the caller. Privileged operations live in the
-- private schema and publish only the data returned by the functions above.
grant usage on schema ff_records to anon, authenticated;
revoke all on ff_records.runs from public, anon, authenticated;
revoke all on function ff_records.profile(jsonb), ff_records.submit(jsonb), ff_records.set_friends(uuid[]),
  ff_records.rankings(jsonb), ff_records.player(uuid), ff_records.amount(jsonb) from public, anon, authenticated;
grant execute on function ff_records.profile(jsonb), ff_records.submit(jsonb),
  ff_records.set_friends(uuid[]) to authenticated;
grant execute on function ff_records.rankings(jsonb), ff_records.player(uuid) to anon, authenticated;

create or replace function public.ff_career_profile(p_profile jsonb)
returns void language sql security invoker set search_path = '' as $$
  select ff_records.profile(p_profile);
$$;

create or replace function public.ff_career_submit(p_event jsonb)
returns void language sql security invoker set search_path = '' as $$
  select ff_records.submit(p_event);
$$;

create or replace function public.ff_career_set_friends(p_users uuid[])
returns void language sql security invoker set search_path = '' as $$
  select ff_records.set_friends(p_users);
$$;

create or replace function public.ff_career_rankings(p_filter jsonb)
returns jsonb language sql stable security invoker set search_path = '' as $$
  select ff_records.rankings(p_filter);
$$;

create or replace function public.ff_career_player(p_user uuid)
returns jsonb language sql stable security invoker set search_path = '' as $$
  select ff_records.player(p_user);
$$;

revoke all on function public.ff_career_profile(jsonb), public.ff_career_submit(jsonb),
  public.ff_career_set_friends(uuid[]), public.ff_career_rankings(jsonb), public.ff_career_player(uuid)
  from public, anon, authenticated;
grant execute on function public.ff_career_profile(jsonb), public.ff_career_submit(jsonb),
  public.ff_career_set_friends(uuid[]) to authenticated;
grant execute on function public.ff_career_rankings(jsonb), public.ff_career_player(uuid)
  to anon, authenticated;

notify pgrst, 'reload schema';
