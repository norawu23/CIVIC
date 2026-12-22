-- 0009_rate_limit_key_hardening.sql
--
-- Amends the rate-limit keying ratified in D-012 §9, on the evidence recorded
-- in D-039 (empirical probe against the real Supabase edge, 2026-08-19).
-- Governing decision for this change: D-040.
--
-- WHAT THIS FIXES (D-020 F1, confirmed exploitable):
--   nuance_consume_rate_limit() keyed the anon 60/hour budget on the LEFTMOST
--   x-forwarded-for hop. The probe showed Supabase's gateway APPENDS the true
--   peer IP at the RIGHTMOST position, leaving the leftmost entry entirely
--   client-supplied:
--       no XFF sent           -> "73.34.16.138"                     (true IP)
--       XFF: 203.0.113.9      -> "203.0.113.9,73.34.16.138"
--       XFF: "203.0.113.9, 198.51.100.7"
--                             -> "203.0.113.9, 198.51.100.7,73.34.16.138"
--   So rotating a fake XFF per request minted a fresh bucket every time and
--   defeated the limit completely. The rightmost entry matched the caller's
--   true egress IP exactly and is gateway-supplied, so it is the only
--   trustworthy hop. (x-real-ip was absent on every probe call — the D-020
--   fallback of "Kong's X-Real-IP equivalent" does not exist on this stack.)
--
-- ALSO RIDES THIS CHANGE (D-020 F2, pre-ratified to land together):
--   * a normalized, length-capped bucket key
--   * a ONE-TIME purge of the historical backlog (below), plus a bounded
--     opportunistic sweep so the table keeps a reaper afterwards
--
-- TWO WAYS THIS CAN FAIL, AND WHICH ONE WAS CHOSEN (D-040):
--   * fail-OPEN — the key varies per request, so every request mints a fresh
--     bucket and the limit does nothing. This is the bug being fixed. Two
--     distinct routes to it are guarded below:
--       (a) UNPARSEABLE forms the IPv4-only probe never observed (host:port,
--           bracketed IPv6). Guarded by normalizing through inet — anything
--           that will not parse collapses to the shared bucket.
--       (b) VALID-BUT-PLENTIFUL addresses. A residential/VPS IPv6 allocation
--           is typically a /64 — 2^64 addresses, every one of them parsing
--           perfectly. Rotating within it would mint a fresh valid bucket per
--           request with no error and no log. Guarded by keying on the
--           NETWORK, not the host: /64 for IPv6, /32 (exact) for IPv4.
--           Currently latent — the endpoint publishes no AAAA record, so no
--           client can reach it over IPv6 — but enabling that is a
--           Supabase-side action needing nothing from this repo, so the guard
--           is in place rather than pending.
--   * fail-CLOSED — many callers share one key and legitimate users are
--     denied. Chosen deliberately as the safer direction: unparseable hops
--     collapse into the shared 'unknown' bucket rather than minting new ones.
--
--   Observability, and its limits (D-040): an unparseable hop emits
--   `raise log`, and every `rate_limited` raise logs its bucket key. That
--   makes a fail-CLOSED collapse greppable (one key saturating for everyone).
--   It does NOT make a fail-OPEN drift self-announcing — a limiter that has
--   gone quiet emits nothing by construction. D-040 records the volume-based
--   check that obligation implies.
--
-- TOPOLOGY (measured, not assumed — correct this if you re-probe):
--   The production endpoint ALREADY sits behind a CDN: phwkudhwebaicsrbsshx
--   .supabase.co resolves to Cloudflare addresses (104.18.38.10,
--   172.64.149.246, verified 2026-08-19). So there are at least two proxies
--   in the chain today, and D-039 nonetheless measured the rightmost hop as
--   the true client IP — meaning Supabase's own Cloudflare-to-gateway trust
--   configuration is what makes that hold. That is a THIRD PARTY's setting.
--   If it changes so the gateway appends the CDN edge IP instead, every
--   visitor collapses into one shared — and perfectly parseable — bucket:
--   a total outage of anon study collection, failing closed, detectable only
--   via the rate_limited bucket-key log below. Re-run the D-039 probe on any
--   custom-domain / proxy / edge change, and treat a single key saturating
--   across unrelated users as the signal that this has happened.
--
-- Scope: replaces ONE function body, purges stale rows once, adds one index.
-- No signature, grant, RPC check order, or table shape changes. The paired
-- test updates are in tests/rpc/b4-nuance.test.mjs (same commit).

begin;

-- ── one-time backlog purge (D-020 F2) ────────────────────────────────────────
-- nuance_rate_limits has had no reaper since 0007, and the confirmed XFF
-- exploitation (D-039) minted one row per spoofed value. Purge that history
-- HERE, in the migration, rather than leaving it for the first production
-- caller to absorb inside their own submission transaction.
--
-- Cost, stated honestly: no index exists yet, so this is a full sequential
-- scan and delete over an exploit-inflated table of unmeasured size, inside
-- this transaction. Then the index build below takes a lock that blocks anon
-- submissions until commit — it CANNOT be built CONCURRENTLY because that is
-- illegal inside a transaction block, and splitting the migration to allow it
-- would leave the purge and the index in separate units. Purging first keeps
-- the blocking build short. Expect a brief write-stall on apply; apply at a
-- quiet moment rather than mid-classroom.
delete from public.nuance_rate_limits
 where window_start < date_trunc('hour', now()) - interval '48 hours';

-- Supports the reaper's range scan and keeps its steady-state cost an empty
-- index probe. NOT partial: a now()-relative predicate is not immutable and
-- therefore not expressible as one.
create index if not exists nuance_rate_limits_window_start_idx
  on public.nuance_rate_limits (window_start);

-- ── replacement helper: key on the rightmost (gateway-appended) hop ──────────
-- Contract unchanged: void, raises message='rate_limited' when the window is
-- saturated. Increment-and-check semantics preserved exactly — when the check
-- raises, the whole RPC transaction (including this increment) rolls back, so
-- a saturated window holds AT the limit rather than growing unboundedly.

create or replace function public.nuance_consume_rate_limit()
returns void
language plpgsql
set search_path = public, pg_temp
as $$
declare
  v_headers text;
  v_xff     text;
  v_parts   text[];
  v_hop     text;
  v_inet    inet;
  v_ip      text;
  v_window  timestamptz := date_trunc('hour', now());
  v_count   int;
begin
  v_headers := nullif(current_setting('request.headers', true), '');
  if v_headers is not null then
    v_xff := coalesce(v_headers::json ->> 'x-forwarded-for', '');
    -- Rightmost comma-separated entry = the hop the gateway appended itself
    -- (D-039). A client can prepend anything it likes; it cannot remove or
    -- outrank this one. btrim covers the observed ", " vs "," spacing — this
    -- is header formatting only, NOT the scoring path where D-015 bars
    -- trimming.
    v_parts := string_to_array(v_xff, ',');
    if v_parts is not null and coalesce(array_length(v_parts, 1), 0) >= 1 then
      v_hop := nullif(btrim(v_parts[array_length(v_parts, 1)], E' \t\r\n'), '');
    end if;
  end if;

  -- Normalize the hop to a canonical NETWORK key. Two guards in one step:
  --   * parse through inet, so an unobserved textual form (host:port,
  --     bracketed IPv6) cannot become a per-request-unique key;
  --   * mask to the network — /64 for IPv6, /32 for IPv4 — so an attacker
  --     holding a whole IPv6 allocation cannot rotate valid addresses inside
  --     it to mint a fresh bucket per request. /64 is the standard smallest
  --     end-site assignment; /32 leaves IPv4 keyed on the exact address, as
  --     before. network() also canonicalizes equivalent IPv6 spellings
  --     (2001:DB8:0:0:0:0:0:1 and 2001:db8::1 land in one bucket).
  -- Strip a bracketed-v6 wrapper, then an IPv4 :port suffix (exactly one
  -- colon), before parsing.
  if v_hop is not null then
    if left(v_hop, 1) = '[' and position(']' in v_hop) > 1 then
      v_hop := substring(v_hop from 2 for position(']' in v_hop) - 2);
    elsif coalesce(array_length(string_to_array(v_hop, ':'), 1), 0) = 2 then
      v_hop := split_part(v_hop, ':', 1);
    end if;

    begin
      v_inet := v_hop::inet;
      v_ip := host(network(set_masklen(
                v_inet,
                case when family(v_inet) = 6 then 64 else 32 end)));
    exception when others then
      v_ip := null;
    end;

    if v_ip is null then
      -- Observability (D-040): a hop that will not normalize means the edge
      -- is shaped differently than D-039 measured. Log it; do not guess.
      raise log 'nuance_consume_rate_limit: unparseable forwarded hop, '
                'falling back to shared bucket (len=%)', length(v_hop);
    end if;
  end if;

  -- Missing/blank/unparseable header falls into a shared 'unknown' bucket —
  -- unchanged in spirit from D-012 §9: fail-closed-ish (unknown callers share
  -- one 60/hour budget), never fail-open. left() caps the stored key
  -- (D-020 F2); 64 is far above any canonical address form (IPv6 max 45
  -- chars) so it cannot truncate a genuine address into a collision.
  v_ip := left(coalesce(v_ip, 'unknown'), 64);

  insert into public.nuance_rate_limits as rl (ip, window_start, count)
  values (v_ip, v_window, 1)
  on conflict (ip, window_start) do update set count = rl.count + 1
  returning rl.count into v_count;

  if v_count > public.nuance_rate_limit_per_hour() then
    -- Observability (D-040): log WHICH bucket saturated. A collapse — every
    -- visitor sharing one key because an upstream proxy's address is being
    -- appended — otherwise looks identical to ordinary limiting from the
    -- outside. One key saturating across unrelated users is the tell, and
    -- this line is what makes it greppable. Emitted before the raise; log
    -- output is not rolled back with the transaction.
    raise log 'nuance_consume_rate_limit: limit reached for bucket %', v_ip;
    raise exception using message = 'rate_limited',
      detail = 'hourly per-IP submission limit reached';
  end if;

  -- Bounded opportunistic reaper (D-020 F2), deliberately placed AFTER the
  -- limit check so a saturated caller never triggers it.
  --
  -- Note the residual, accepted in D-040: a caller CAN still re-reach this
  -- line on a transaction that later rolls back — submit_nuance_day30_anon
  -- raises baseline_missing after consuming the limit (0007), which undoes
  -- the increment, so v_count is 1 again on the next attempt. That
  -- pre-existing never-commit path is not created or widened here; it is
  -- made harmless by the LIMIT plus the one-time purge above, which leave
  -- this delete an empty indexed range scan in steady state.
  if v_count = 1 then
    delete from public.nuance_rate_limits
     where ctid in (
       select ctid from public.nuance_rate_limits
        where window_start < v_window - interval '48 hours'
        order by ctid          -- deterministic lock order: two concurrent
                               -- first-of-window sweeps would otherwise be
                               -- free to grab overlapping stale rows in
                               -- opposite orders and deadlock, surfacing to a
                               -- legitimate submitter as an opaque error.
        limit 500
     );
  end if;
end;
$$;

-- Grant wall re-asserted (0007 convention): ALTER DEFAULT PRIVILEGES on the
-- real Supabase stack grants execute to anon/authenticated at creation time,
-- so a PUBLIC-only revoke would leave those standing. create-or-replace keeps
-- existing ACLs, but re-running these is idempotent and self-documenting.
revoke execute on function public.nuance_consume_rate_limit() from public;
revoke execute on function public.nuance_consume_rate_limit() from anon, authenticated;

commit;
