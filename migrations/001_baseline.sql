-- Route Board baseline schema.
--
-- One file in place of the history of migrations this app grew up with. It is
-- the core schema exactly as that history left it. The optional add-ons keep
-- their own files, so either can be taken out on its own.
--
-- Default settings and starter data are in 004_defaults.sql, not here, so the
-- schema says nothing about any particular business.
--
-- New changes go in new numbered files after these. Never edit this one.

CREATE TYPE public.lead_state AS ENUM (
    'none',
    'maybe',
    'lead',
    'dead'
);

CREATE TABLE public.archived_items (
    id integer NOT NULL,
    kind text NOT NULL,
    ref_id integer NOT NULL,
    label text NOT NULL,
    detail text,
    happened_at timestamp with time zone,
    payload jsonb NOT NULL,
    archived_at timestamp with time zone DEFAULT now() NOT NULL,
    archived_by integer
);

CREATE SEQUENCE public.archived_items_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE public.archived_items_id_seq OWNED BY public.archived_items.id;

CREATE TABLE public.calendar_entries (
    id integer NOT NULL,
    kind text DEFAULT 'event'::text NOT NULL,
    title text NOT NULL,
    day date NOT NULL,
    start_time time without time zone,
    end_time time without time zone,
    site_id integer,
    for_user_id integer,
    note text,
    created_by integer,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT calendar_entries_kind_check CHECK ((kind = ANY (ARRAY['meeting'::text, 'event'::text, 'timeoff'::text]))),
    CONSTRAINT calendar_entries_times CHECK (((end_time IS NULL) OR (start_time IS NULL) OR (end_time >= start_time)))
);

CREATE SEQUENCE public.calendar_entries_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE public.calendar_entries_id_seq OWNED BY public.calendar_entries.id;

CREATE TABLE public.calls (
    id integer NOT NULL,
    site_id integer NOT NULL,
    user_id integer,
    called_at timestamp with time zone DEFAULT now() NOT NULL,
    outcome text NOT NULL,
    spoke_with text,
    contact_role text,
    note text,
    next_action text,
    callback_on date,
    appointment_at timestamp with time zone,
    minutes integer,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    lead public.lead_state,
    confirms_call_id integer,
    confirmation text,
    callback_at timestamp with time zone,
    direction text DEFAULT 'out'::text NOT NULL,
    answers_call_id integer,
    CONSTRAINT calls_confirmation_check CHECK (((confirmation IS NULL) OR (confirmation = ANY (ARRAY['confirmed'::text, 'moved'::text, 'no_answer'::text])))),
    CONSTRAINT calls_direction_check CHECK ((direction = ANY (ARRAY['out'::text, 'in'::text]))),
    CONSTRAINT calls_outcome_check CHECK ((outcome = ANY (ARRAY['reached'::text, 'gatekeeper'::text, 'voicemail'::text, 'no_answer'::text, 'callback'::text, 'wrong_number'::text, 'wrong_address'::text, 'refused'::text])))
);

CREATE SEQUENCE public.calls_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE public.calls_id_seq OWNED BY public.calls.id;

CREATE TABLE public.cheat_sheets (
    therapy text NOT NULL,
    lines_fit text,
    how_to_refer text,
    what_we_need text,
    benefits_check text,
    form_url text,
    signed_order text,
    notes text,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_by integer
);

CREATE TABLE public.cluster_settings (
    id integer DEFAULT 1 NOT NULL,
    radius_mi double precision DEFAULT 2.5 NOT NULL,
    max_sites integer DEFAULT 12 NOT NULL,
    merge_mi double precision DEFAULT 5 NOT NULL,
    built_at timestamp with time zone,
    built_by integer,
    CONSTRAINT cluster_settings_one_row CHECK ((id = 1))
);

CREATE TABLE public.clusters (
    id integer NOT NULL,
    label text NOT NULL,
    lat double precision,
    lng double precision,
    radius_mi double precision DEFAULT 0 NOT NULL,
    n_sites integer DEFAULT 0 NOT NULL,
    active boolean DEFAULT true NOT NULL,
    built_at timestamp with time zone DEFAULT now() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    code text,
    rank smallint,
    rank_by integer,
    rank_at timestamp with time zone,
    rank_note text,
    CONSTRAINT clusters_rank_positive CHECK (((rank IS NULL) OR (rank > 0)))
);

CREATE SEQUENCE public.clusters_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE public.clusters_id_seq OWNED BY public.clusters.id;

CREATE TABLE public.conversation_people (
    conversation_id integer NOT NULL,
    user_id integer NOT NULL,
    added_by integer,
    added_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.conversations (
    id integer NOT NULL,
    kind text NOT NULL,
    site_id integer,
    title text,
    created_by integer,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    last_message_at timestamp with time zone,
    dm_a integer,
    dm_b integer,
    dm_key text,
    everyone boolean DEFAULT false NOT NULL,
    CONSTRAINT conversations_kind_check CHECK ((kind = ANY (ARRAY['site'::text, 'room'::text, 'dm'::text]))),
    CONSTRAINT conversations_shape_check CHECK ((((kind = 'site'::text) AND (site_id IS NOT NULL)) OR ((kind = 'room'::text) AND (title IS NOT NULL)) OR (kind = 'dm'::text)))
);

CREATE SEQUENCE public.conversations_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE public.conversations_id_seq OWNED BY public.conversations.id;

CREATE TABLE public.cycle_slot_clusters (
    slot_id integer NOT NULL,
    cluster_id integer NOT NULL
);

CREATE TABLE public.cycle_slots (
    id integer NOT NULL,
    cycle_id integer NOT NULL,
    week integer NOT NULL,
    weekday integer NOT NULL,
    user_id integer,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT cycle_slots_week_check CHECK ((week >= 0)),
    CONSTRAINT cycle_slots_weekday_check CHECK (((weekday >= 1) AND (weekday <= 7)))
);

CREATE SEQUENCE public.cycle_slots_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE public.cycle_slots_id_seq OWNED BY public.cycle_slots.id;

CREATE TABLE public.cycles (
    id integer NOT NULL,
    name text NOT NULL,
    kind text DEFAULT 'routes'::text NOT NULL,
    weeks integer DEFAULT 3 NOT NULL,
    anchor_date date NOT NULL,
    per_day integer DEFAULT 8 NOT NULL,
    active boolean DEFAULT true NOT NULL,
    created_by integer,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT cycles_kind_check CHECK ((kind = ANY (ARRAY['routes'::text, 'calls'::text]))),
    CONSTRAINT cycles_per_day_check CHECK (((per_day >= 1) AND (per_day <= 60))),
    CONSTRAINT cycles_weeks_check CHECK (((weeks >= 1) AND (weeks <= 8)))
);

CREATE SEQUENCE public.cycles_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE public.cycles_id_seq OWNED BY public.cycles.id;

CREATE TABLE public.data_edits (
    id integer NOT NULL,
    site_id integer,
    provider_id integer,
    subject text DEFAULT 'site'::text NOT NULL,
    field text NOT NULL,
    old_value text,
    new_value text,
    edited_by integer,
    edited_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT data_edits_subject_check CHECK ((subject = ANY (ARRAY['site'::text, 'provider'::text, 'contact'::text])))
);

CREATE SEQUENCE public.data_edits_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE public.data_edits_id_seq OWNED BY public.data_edits.id;

CREATE TABLE public.day_plans (
    id integer NOT NULL,
    user_id integer NOT NULL,
    plan_date date NOT NULL,
    zone_id integer,
    created_by integer,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    cycle_id integer,
    cycle_week integer,
    cluster_id integer,
    start_lat double precision,
    start_lng double precision,
    start_at timestamp with time zone,
    start_source text,
    ended_at timestamp with time zone,
    ended_lat double precision,
    ended_lng double precision
);

CREATE SEQUENCE public.day_plans_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE public.day_plans_id_seq OWNED BY public.day_plans.id;

CREATE TABLE public.error_log (
    ref text NOT NULL,
    at timestamp with time zone DEFAULT now() NOT NULL,
    kind text DEFAULT 'server'::text NOT NULL,
    status integer,
    method text,
    path text,
    user_id integer,
    role text,
    message text NOT NULL,
    detail jsonb DEFAULT '{}'::jsonb NOT NULL,
    CONSTRAINT error_log_kind_check CHECK ((kind = ANY (ARRAY['server'::text, 'client'::text])))
);

CREATE TABLE public.followup_owners (
    item_key text NOT NULL,
    kind text NOT NULL,
    site_id integer,
    ref_id integer,
    user_id integer,
    assigned_by integer,
    assigned_at timestamp with time zone DEFAULT now() NOT NULL,
    note text,
    due_on date
);

CREATE TABLE public.import_batches (
    id integer NOT NULL,
    filename text NOT NULL,
    uploaded_by integer,
    row_count integer DEFAULT 0 NOT NULL,
    sites_created integer DEFAULT 0 NOT NULL,
    sites_updated integer DEFAULT 0 NOT NULL,
    providers_created integer DEFAULT 0 NOT NULL,
    providers_updated integer DEFAULT 0 NOT NULL,
    skipped integer DEFAULT 0 NOT NULL,
    warnings jsonb DEFAULT '[]'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    audit jsonb DEFAULT '{}'::jsonb NOT NULL
);

CREATE SEQUENCE public.import_batches_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE public.import_batches_id_seq OWNED BY public.import_batches.id;

CREATE TABLE public.lead_actions (
    id integer NOT NULL,
    site_id integer NOT NULL,
    action text NOT NULL,
    assigned_to integer,
    due_on date,
    reason text,
    created_by integer NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    closed_at timestamp with time zone,
    closed_by integer,
    CONSTRAINT lead_actions_action_check CHECK ((action = ANY (ARRAY['priority'::text, 'dismissed'::text, 'assigned'::text, 'intake'::text])))
);

CREATE SEQUENCE public.lead_actions_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE public.lead_actions_id_seq OWNED BY public.lead_actions.id;

CREATE TABLE public.message_reads (
    conversation_id integer NOT NULL,
    user_id integer NOT NULL,
    last_read_id integer DEFAULT 0 NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    unread_from integer
);

CREATE TABLE public.messages (
    id integer NOT NULL,
    conversation_id integer NOT NULL,
    user_id integer,
    body text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    deleted_at timestamp with time zone,
    deleted_by integer
);

CREATE SEQUENCE public.messages_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE public.messages_id_seq OWNED BY public.messages.id;

CREATE TABLE public.notifications (
    id integer NOT NULL,
    user_id integer NOT NULL,
    kind text NOT NULL,
    title text NOT NULL,
    body text,
    link text,
    actor_id integer,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    read_at timestamp with time zone
);

CREATE SEQUENCE public.notifications_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE public.notifications_id_seq OWNED BY public.notifications.id;

CREATE TABLE public.npi_checks (
    npi text NOT NULL,
    site_id integer,
    reg_name text,
    reg_addr text,
    reg_city text,
    reg_state text,
    reg_zip text,
    reg_phone text,
    verdict text NOT NULL,
    checked_at timestamp with time zone DEFAULT now() NOT NULL,
    resolved text,
    resolved_at timestamp with time zone,
    resolved_by integer,
    CONSTRAINT npi_checks_resolved_check CHECK ((resolved = ANY (ARRAY['registry'::text, 'ours'::text]))),
    CONSTRAINT npi_checks_verdict_check CHECK ((verdict = ANY (ARRAY['match'::text, 'differs'::text, 'missing'::text, 'unknown'::text, 'error'::text])))
);

CREATE TABLE public.plan_acks (
    plan_id integer NOT NULL,
    acked_by integer NOT NULL,
    acked_at timestamp with time zone DEFAULT now() NOT NULL,
    note text
);

CREATE TABLE public.plan_stops (
    id integer NOT NULL,
    plan_id integer NOT NULL,
    site_id integer NOT NULL,
    seq integer NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    en_route_at timestamp with time zone,
    arrived_at timestamp with time zone,
    arrival_lat double precision,
    arrival_lng double precision,
    arrival_meters double precision,
    arrival_source text,
    skip_reason text,
    skip_note text,
    anchor_at time without time zone,
    carried_over boolean DEFAULT false NOT NULL,
    carried_from date,
    CONSTRAINT plan_stops_arrival_source_check CHECK ((arrival_source = ANY (ARRAY['geofence'::text, 'manual'::text]))),
    CONSTRAINT plan_stops_skip_reason_check CHECK (((skip_reason IS NULL) OR (skip_reason = ANY (ARRAY['closed'::text, 'ran_out_of_time'::text, 'no_parking'::text, 'unsafe'::text, 'told_to_leave'::text, 'practice_declined'::text, 'other'::text])))),
    CONSTRAINT plan_stops_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'en_route'::text, 'arrived'::text, 'in_encounter'::text, 'done'::text, 'skipped'::text])))
);

CREATE SEQUENCE public.plan_stops_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE public.plan_stops_id_seq OWNED BY public.plan_stops.id;

CREATE TABLE public.provider_therapies (
    provider_id integer NOT NULL,
    therapy_id integer NOT NULL,
    claims integer,
    patients integer,
    sends_to_org text,
    send_share numeric(4,3),
    org_category text,
    source text,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    holder text,
    set_by_hand boolean DEFAULT false NOT NULL,
    set_by integer,
    set_at timestamp with time zone,
    note text,
    added_by_hand boolean DEFAULT false NOT NULL,
    CONSTRAINT provider_therapies_org_category_check CHECK ((org_category = ANY (ARRAY['rival'::text, 'hospital'::text, 'practice'::text, 'unknown'::text])))
);

CREATE TABLE public.providers (
    id integer NOT NULL,
    npi text NOT NULL,
    site_id integer NOT NULL,
    name text NOT NULL,
    credential text,
    specialty text,
    subspecialty text,
    is_ig_relevant boolean DEFAULT false NOT NULL,
    sends_to_org text,
    send_share numeric(4,3),
    org_category text,
    active boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    edited_fields text[] DEFAULT '{}'::text[] NOT NULL,
    added_by_hand boolean DEFAULT false NOT NULL,
    deactivated_by_hand boolean DEFAULT false NOT NULL,
    CONSTRAINT providers_org_category_check CHECK ((org_category = ANY (ARRAY['rival'::text, 'hospital'::text, 'practice'::text, 'unknown'::text])))
);

CREATE SEQUENCE public.providers_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE public.providers_id_seq OWNED BY public.providers.id;

CREATE TABLE public.push_subscriptions (
    id integer NOT NULL,
    user_id integer NOT NULL,
    endpoint text NOT NULL,
    p256dh text NOT NULL,
    auth text NOT NULL,
    label text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    last_ok_at timestamp with time zone,
    last_fail_at timestamp with time zone,
    last_fail text,
    fail_count integer DEFAULT 0 NOT NULL
);

CREATE SEQUENCE public.push_subscriptions_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE public.push_subscriptions_id_seq OWNED BY public.push_subscriptions.id;

CREATE TABLE public.referrals (
    id integer NOT NULL,
    site_id integer,
    provider_id integer,
    received_date date NOT NULL,
    therapy text,
    status text DEFAULT 'received'::text NOT NULL,
    logged_by integer,
    note text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    attributed_kind text,
    attributed_visit_id integer,
    attributed_call_id integer,
    attributed_user_id integer,
    attributed_at timestamp with time zone,
    days_after integer,
    attributed_checked_at timestamp with time zone,
    status_reason text,
    chase_by date,
    status_changed_at timestamp with time zone,
    status_changed_by integer,
    external_ref text,
    CONSTRAINT referrals_attributed_kind_check CHECK (((attributed_kind IS NULL) OR (attributed_kind = ANY (ARRAY['visit'::text, 'call'::text])))),
    CONSTRAINT referrals_status_check CHECK ((status = ANY (ARRAY['received'::text, 'accepted'::text, 'started'::text, 'declined'::text, 'missing_info'::text, 'lost'::text])))
);

CREATE SEQUENCE public.referrals_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE public.referrals_id_seq OWNED BY public.referrals.id;

CREATE TABLE public.rep_positions (
    user_id integer NOT NULL,
    lat double precision NOT NULL,
    lng double precision NOT NULL,
    accuracy_m double precision,
    heading_to integer,
    eta_minutes integer,
    distance_mi double precision,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.route_pings (
    id bigint NOT NULL,
    user_id integer NOT NULL,
    plan_id integer,
    stop_id integer,
    lat double precision NOT NULL,
    lng double precision NOT NULL,
    accuracy_m double precision,
    at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE SEQUENCE public.route_pings_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE public.route_pings_id_seq OWNED BY public.route_pings.id;

CREATE TABLE public.session (
    sid character varying NOT NULL,
    sess json NOT NULL,
    expire timestamp(6) without time zone NOT NULL
);

CREATE TABLE public.settings (
    key text NOT NULL,
    value jsonb NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.site_address_flags (
    id integer NOT NULL,
    site_id integer NOT NULL,
    raised_by integer,
    raised_at timestamp with time zone DEFAULT now() NOT NULL,
    stop_id integer,
    kind text DEFAULT 'other'::text NOT NULL,
    note text,
    lat double precision,
    lng double precision,
    accuracy_m double precision,
    resolved_at timestamp with time zone,
    resolved_by integer,
    resolution text,
    CONSTRAINT site_address_flags_kind_check CHECK ((kind = ANY (ARRAY['not_here'::text, 'wrong_suite'::text, 'closed'::text, 'someone_else'::text, 'other'::text])))
);

CREATE SEQUENCE public.site_address_flags_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE public.site_address_flags_id_seq OWNED BY public.site_address_flags.id;

CREATE TABLE public.site_contacts (
    id integer NOT NULL,
    site_id integer NOT NULL,
    name text NOT NULL,
    role text,
    phone text,
    email text,
    notes text,
    created_by integer,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    routes_referrals boolean DEFAULT false NOT NULL
);

CREATE SEQUENCE public.site_contacts_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE public.site_contacts_id_seq OWNED BY public.site_contacts.id;

CREATE TABLE public.site_photos (
    id integer NOT NULL,
    site_id integer NOT NULL,
    kind text NOT NULL,
    mime text NOT NULL,
    bytes bytea NOT NULL,
    byte_size integer NOT NULL,
    width integer,
    height integer,
    caption text,
    taken_by integer,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT site_photos_kind_check CHECK ((kind = ANY (ARRAY['building'::text, 'card'::text]))),
    CONSTRAINT site_photos_mime_check CHECK ((mime = ANY (ARRAY['image/jpeg'::text, 'image/png'::text, 'image/webp'::text])))
);

CREATE SEQUENCE public.site_photos_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE public.site_photos_id_seq OWNED BY public.site_photos.id;

CREATE TABLE public.site_stage_events (
    id integer NOT NULL,
    site_id integer NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    from_stage smallint,
    to_stage smallint NOT NULL,
    cause text NOT NULL,
    visit_id integer,
    call_id integer,
    referral_id integer,
    user_id integer,
    reason text,
    CONSTRAINT site_stage_events_cause_check CHECK ((cause = ANY (ARRAY['debrief'::text, 'call'::text, 'qualification'::text, 'referral'::text, 'manager'::text, 'backfill'::text]))),
    CONSTRAINT site_stage_events_manager_needs_reason CHECK (((cause <> 'manager'::text) OR ((reason IS NOT NULL) AND (length(btrim(reason)) > 0)))),
    CONSTRAINT site_stage_events_to_stage_check CHECK (((to_stage >= 0) AND (to_stage <= 5)))
);

CREATE SEQUENCE public.site_stage_events_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE public.site_stage_events_id_seq OWNED BY public.site_stage_events.id;

CREATE TABLE public.sites (
    id integer NOT NULL,
    addr_key text NOT NULL,
    name text NOT NULL,
    name_source text DEFAULT 'account'::text NOT NULL,
    name_verified boolean DEFAULT false NOT NULL,
    addr text NOT NULL,
    city text,
    state text DEFAULT 'OH'::text,
    zip text,
    phone text,
    lat double precision,
    lng double precision,
    geo_source text DEFAULT 'zip_centroid'::text,
    zone_id integer,
    tier text DEFAULT 'C'::text NOT NULL,
    cadence_days integer DEFAULT 90 NOT NULL,
    best_window text,
    n_providers integer DEFAULT 0 NOT NULL,
    n_ig integer DEFAULT 0 NOT NULL,
    n_split integer DEFAULT 0 NOT NULL,
    dom_category text DEFAULT 'unknown'::text NOT NULL,
    top_orgs jsonb DEFAULT '[]'::jsonb NOT NULL,
    specialties jsonb DEFAULT '[]'::jsonb NOT NULL,
    notes text,
    active boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    therapy_mix jsonb DEFAULT '{}'::jsonb NOT NULL,
    visit_policy text DEFAULT 'unknown'::text NOT NULL,
    referral_contact text,
    referral_contact_role text,
    provider_days jsonb DEFAULT '[]'::jsonb NOT NULL,
    intel_note text,
    intel_verified_at timestamp with time zone,
    intel_by integer,
    do_not_call boolean DEFAULT false NOT NULL,
    assigned_to integer,
    assigned_by integer,
    assigned_at timestamp with time zone,
    assign_note text,
    assign_due date,
    lead public.lead_state DEFAULT 'none'::public.lead_state NOT NULL,
    lead_at timestamp with time zone,
    lead_by integer,
    lead_note text,
    last_seen_at timestamp with time zone,
    last_seen_batch integer,
    winnable_n integer DEFAULT 0 NOT NULL,
    holder_mix jsonb DEFAULT '{}'::jsonb NOT NULL,
    opportunity_score numeric,
    opportunity_scored_at timestamp with time zone,
    discovery_flagged_at timestamp with time zone,
    discovery_flag_tries integer,
    discovery_cleared_at timestamp with time zone,
    discovery_cleared_by integer,
    expects_referral_at timestamp with time zone,
    expects_referral_by integer,
    edited_fields text[] DEFAULT '{}'::text[] NOT NULL,
    cluster_id integer,
    intro_emailed_at timestamp with time zone,
    intro_emailed_by integer,
    addr_suspect_at timestamp with time zone,
    addr_suspect_by integer,
    addr_suspect_note text,
    stage smallint DEFAULT 0 NOT NULL,
    stage_since timestamp with time zone,
    stage_hold text,
    stage_hold_reason text,
    stage_hold_at timestamp with time zone,
    stage_hold_by integer,
    qual_in_house text,
    qual_in_house_drugs text,
    qual_chair_wait text,
    qual_sends_to text,
    qual_sends_to_note text,
    qual_forced_out text,
    qual_at timestamp with time zone,
    qual_by integer,
    CONSTRAINT sites_dom_category_check CHECK ((dom_category = ANY (ARRAY['rival'::text, 'hospital'::text, 'practice'::text, 'unknown'::text]))),
    CONSTRAINT sites_geo_source_check CHECK ((geo_source = ANY (ARRAY['zip_centroid'::text, 'geocoded'::text, 'rep_confirmed'::text, 'manual'::text]))),
    CONSTRAINT sites_qual_in_house_check CHECK (((qual_in_house IS NULL) OR (qual_in_house = ANY (ARRAY['none'::text, 'some'::text, 'all'::text])))),
    CONSTRAINT sites_qual_sends_to_check CHECK (((qual_sends_to IS NULL) OR (qual_sends_to = ANY (ARRAY['right'::text, 'partly'::text, 'wrong'::text])))),
    CONSTRAINT sites_stage_check CHECK (((stage >= 0) AND (stage <= 5))),
    CONSTRAINT sites_stage_hold_check CHECK (((stage_hold IS NULL) OR (stage_hold = ANY (ARRAY['calls_only'::text, 'not_a_fit'::text])))),
    CONSTRAINT sites_tier_check CHECK ((tier = ANY (ARRAY['A'::text, 'B'::text, 'C'::text]))),
    CONSTRAINT sites_visit_policy_check CHECK ((visit_policy = ANY (ARRAY['walk_in'::text, 'appointment'::text, 'no_reps'::text, 'unknown'::text])))
);

CREATE SEQUENCE public.sites_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE public.sites_id_seq OWNED BY public.sites.id;

CREATE TABLE public.therapies (
    id integer NOT NULL,
    code text NOT NULL,
    name text NOT NULL,
    weight numeric(4,2) DEFAULT 1.00 NOT NULL,
    markers jsonb DEFAULT '[]'::jsonb NOT NULL,
    active boolean DEFAULT true NOT NULL,
    sort_order integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT therapies_weight_check CHECK (((weight >= (0)::numeric) AND (weight <= (10)::numeric)))
);

CREATE SEQUENCE public.therapies_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE public.therapies_id_seq OWNED BY public.therapies.id;

CREATE TABLE public.users (
    id integer NOT NULL,
    email text NOT NULL,
    name text NOT NULL,
    role text NOT NULL,
    password_hash text,
    auth_provider text DEFAULT 'local'::text NOT NULL,
    external_id text,
    active boolean DEFAULT true NOT NULL,
    invite_token text,
    invite_expires timestamp with time zone,
    must_set_password boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    last_login_at timestamp with time zone,
    prefs jsonb DEFAULT '{}'::jsonb NOT NULL,
    removed_at timestamp with time zone,
    removed_by integer,
    CONSTRAINT users_auth_provider_check CHECK ((auth_provider = ANY (ARRAY['local'::text, 'entra'::text, 'google'::text]))),
    CONSTRAINT users_role_check CHECK ((role = ANY (ARRAY['rep'::text, 'manager'::text, 'owner'::text, 'intake'::text, 'caller'::text])))
);

CREATE SEQUENCE public.users_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE public.users_id_seq OWNED BY public.users.id;

CREATE TABLE public.visits (
    id integer NOT NULL,
    site_id integer NOT NULL,
    user_id integer NOT NULL,
    plan_id integer,
    checked_in_at timestamp with time zone DEFAULT now() NOT NULL,
    outcome text,
    contact_name text,
    contact_role text,
    note text,
    next_action text,
    next_visit_due date,
    lat double precision,
    lng double precision,
    meters_from_site double precision,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    status text DEFAULT 'complete'::text NOT NULL,
    stop_id integer,
    started_at timestamp with time zone,
    ended_at timestamp with time zone,
    duration_seconds integer,
    covered jsonb DEFAULT '[]'::jsonb NOT NULL,
    debrief jsonb DEFAULT '{}'::jsonb NOT NULL,
    met_who text,
    met_name text,
    went text,
    caller_info text,
    caller_info_note text,
    unanswered text,
    next_step text,
    visit_type text,
    booked_kind text,
    next_step_on date,
    no_move_reason text,
    CONSTRAINT visits_booked_kind_check CHECK (((booked_kind IS NULL) OR (booked_kind = ANY (ARRAY['revisit'::text, 'lunch'::text, 'in_service'::text, 'meeting'::text])))),
    CONSTRAINT visits_caller_info_check CHECK (((caller_info IS NULL) OR (caller_info = ANY (ARRAY['right'::text, 'partly'::text, 'wrong'::text])))),
    CONSTRAINT visits_complete_needs_outcome CHECK (((status <> 'complete'::text) OR (outcome IS NOT NULL))),
    CONSTRAINT visits_met_who_check CHECK (((met_who IS NULL) OR (met_who = ANY (ARRAY['prescriber'::text, 'coordinator'::text, 'office_manager'::text, 'front_desk'::text, 'nobody'::text])))),
    CONSTRAINT visits_next_step_check CHECK (((next_step IS NULL) OR (next_step = ANY (ARRAY['revisit'::text, 'has_patient'::text, 'send_info'::text, 'not_a_fit'::text])))),
    CONSTRAINT visits_no_move_reason_check CHECK (((no_move_reason IS NULL) OR (no_move_reason = ANY (ARRAY['next_step_booked'::text, 'right_person_out'::text, 'not_interested'::text, 'infuses_everything'::text, 'uses_another_provider'::text, 'other'::text])))),
    CONSTRAINT visits_outcome_check CHECK (((outcome IS NULL) OR (outcome = ANY (ARRAY['prescriber'::text, 'coordinator'::text, 'staff'::text, 'materials'::text, 'closed'::text, 'declined'::text])))),
    CONSTRAINT visits_status_check CHECK ((status = ANY (ARRAY['in_progress'::text, 'complete'::text, 'abandoned'::text]))),
    CONSTRAINT visits_visit_type_check CHECK (((visit_type IS NULL) OR (visit_type = ANY (ARRAY['drop_in'::text, 'booked_meeting'::text, 'lunch'::text])))),
    CONSTRAINT visits_went_check CHECK (((went IS NULL) OR (went = ANY (ARRAY['good'::text, 'ok'::text, 'poor'::text]))))
);

CREATE SEQUENCE public.visits_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE public.visits_id_seq OWNED BY public.visits.id;

CREATE TABLE public.zones (
    id integer NOT NULL,
    name text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE SEQUENCE public.zones_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE public.zones_id_seq OWNED BY public.zones.id;

ALTER TABLE ONLY public.archived_items ALTER COLUMN id SET DEFAULT nextval('public.archived_items_id_seq'::regclass);

ALTER TABLE ONLY public.calendar_entries ALTER COLUMN id SET DEFAULT nextval('public.calendar_entries_id_seq'::regclass);

ALTER TABLE ONLY public.calls ALTER COLUMN id SET DEFAULT nextval('public.calls_id_seq'::regclass);

ALTER TABLE ONLY public.clusters ALTER COLUMN id SET DEFAULT nextval('public.clusters_id_seq'::regclass);

ALTER TABLE ONLY public.conversations ALTER COLUMN id SET DEFAULT nextval('public.conversations_id_seq'::regclass);

ALTER TABLE ONLY public.cycle_slots ALTER COLUMN id SET DEFAULT nextval('public.cycle_slots_id_seq'::regclass);

ALTER TABLE ONLY public.cycles ALTER COLUMN id SET DEFAULT nextval('public.cycles_id_seq'::regclass);

ALTER TABLE ONLY public.data_edits ALTER COLUMN id SET DEFAULT nextval('public.data_edits_id_seq'::regclass);

ALTER TABLE ONLY public.day_plans ALTER COLUMN id SET DEFAULT nextval('public.day_plans_id_seq'::regclass);

ALTER TABLE ONLY public.import_batches ALTER COLUMN id SET DEFAULT nextval('public.import_batches_id_seq'::regclass);

ALTER TABLE ONLY public.lead_actions ALTER COLUMN id SET DEFAULT nextval('public.lead_actions_id_seq'::regclass);

ALTER TABLE ONLY public.messages ALTER COLUMN id SET DEFAULT nextval('public.messages_id_seq'::regclass);

ALTER TABLE ONLY public.notifications ALTER COLUMN id SET DEFAULT nextval('public.notifications_id_seq'::regclass);

ALTER TABLE ONLY public.plan_stops ALTER COLUMN id SET DEFAULT nextval('public.plan_stops_id_seq'::regclass);

ALTER TABLE ONLY public.providers ALTER COLUMN id SET DEFAULT nextval('public.providers_id_seq'::regclass);

ALTER TABLE ONLY public.push_subscriptions ALTER COLUMN id SET DEFAULT nextval('public.push_subscriptions_id_seq'::regclass);

ALTER TABLE ONLY public.referrals ALTER COLUMN id SET DEFAULT nextval('public.referrals_id_seq'::regclass);

ALTER TABLE ONLY public.route_pings ALTER COLUMN id SET DEFAULT nextval('public.route_pings_id_seq'::regclass);

ALTER TABLE ONLY public.site_address_flags ALTER COLUMN id SET DEFAULT nextval('public.site_address_flags_id_seq'::regclass);

ALTER TABLE ONLY public.site_contacts ALTER COLUMN id SET DEFAULT nextval('public.site_contacts_id_seq'::regclass);

ALTER TABLE ONLY public.site_photos ALTER COLUMN id SET DEFAULT nextval('public.site_photos_id_seq'::regclass);

ALTER TABLE ONLY public.site_stage_events ALTER COLUMN id SET DEFAULT nextval('public.site_stage_events_id_seq'::regclass);

ALTER TABLE ONLY public.sites ALTER COLUMN id SET DEFAULT nextval('public.sites_id_seq'::regclass);

ALTER TABLE ONLY public.therapies ALTER COLUMN id SET DEFAULT nextval('public.therapies_id_seq'::regclass);

ALTER TABLE ONLY public.users ALTER COLUMN id SET DEFAULT nextval('public.users_id_seq'::regclass);

ALTER TABLE ONLY public.visits ALTER COLUMN id SET DEFAULT nextval('public.visits_id_seq'::regclass);

ALTER TABLE ONLY public.zones ALTER COLUMN id SET DEFAULT nextval('public.zones_id_seq'::regclass);

ALTER TABLE ONLY public.archived_items
    ADD CONSTRAINT archived_items_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.calendar_entries
    ADD CONSTRAINT calendar_entries_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.calls
    ADD CONSTRAINT calls_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.cheat_sheets
    ADD CONSTRAINT cheat_sheets_pkey PRIMARY KEY (therapy);

ALTER TABLE ONLY public.cluster_settings
    ADD CONSTRAINT cluster_settings_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.clusters
    ADD CONSTRAINT clusters_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.conversation_people
    ADD CONSTRAINT conversation_people_pkey PRIMARY KEY (conversation_id, user_id);

ALTER TABLE ONLY public.conversations
    ADD CONSTRAINT conversations_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.cycle_slot_clusters
    ADD CONSTRAINT cycle_slot_clusters_pkey PRIMARY KEY (slot_id, cluster_id);

ALTER TABLE ONLY public.cycle_slots
    ADD CONSTRAINT cycle_slots_cycle_id_week_weekday_user_id_key UNIQUE (cycle_id, week, weekday, user_id);

ALTER TABLE ONLY public.cycle_slots
    ADD CONSTRAINT cycle_slots_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.cycles
    ADD CONSTRAINT cycles_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.data_edits
    ADD CONSTRAINT data_edits_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.day_plans
    ADD CONSTRAINT day_plans_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.day_plans
    ADD CONSTRAINT day_plans_user_id_plan_date_key UNIQUE (user_id, plan_date);

ALTER TABLE ONLY public.error_log
    ADD CONSTRAINT error_log_pkey PRIMARY KEY (ref);

ALTER TABLE ONLY public.followup_owners
    ADD CONSTRAINT followup_owners_pkey PRIMARY KEY (item_key);

ALTER TABLE ONLY public.import_batches
    ADD CONSTRAINT import_batches_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.lead_actions
    ADD CONSTRAINT lead_actions_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.message_reads
    ADD CONSTRAINT message_reads_pkey PRIMARY KEY (conversation_id, user_id);

ALTER TABLE ONLY public.messages
    ADD CONSTRAINT messages_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.notifications
    ADD CONSTRAINT notifications_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.npi_checks
    ADD CONSTRAINT npi_checks_pkey PRIMARY KEY (npi);

ALTER TABLE ONLY public.plan_acks
    ADD CONSTRAINT plan_acks_pkey PRIMARY KEY (plan_id);

ALTER TABLE ONLY public.plan_stops
    ADD CONSTRAINT plan_stops_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.plan_stops
    ADD CONSTRAINT plan_stops_plan_id_site_id_key UNIQUE (plan_id, site_id);

ALTER TABLE ONLY public.provider_therapies
    ADD CONSTRAINT provider_therapies_pkey PRIMARY KEY (provider_id, therapy_id);

ALTER TABLE ONLY public.providers
    ADD CONSTRAINT providers_npi_key UNIQUE (npi);

ALTER TABLE ONLY public.providers
    ADD CONSTRAINT providers_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.push_subscriptions
    ADD CONSTRAINT push_subscriptions_endpoint_key UNIQUE (endpoint);

ALTER TABLE ONLY public.push_subscriptions
    ADD CONSTRAINT push_subscriptions_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.referrals
    ADD CONSTRAINT referrals_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.rep_positions
    ADD CONSTRAINT rep_positions_pkey PRIMARY KEY (user_id);

ALTER TABLE ONLY public.route_pings
    ADD CONSTRAINT route_pings_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.session
    ADD CONSTRAINT session_pkey PRIMARY KEY (sid);

ALTER TABLE ONLY public.settings
    ADD CONSTRAINT settings_pkey PRIMARY KEY (key);

ALTER TABLE ONLY public.site_address_flags
    ADD CONSTRAINT site_address_flags_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.site_contacts
    ADD CONSTRAINT site_contacts_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.site_photos
    ADD CONSTRAINT site_photos_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.site_stage_events
    ADD CONSTRAINT site_stage_events_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.sites
    ADD CONSTRAINT sites_addr_key_key UNIQUE (addr_key);

ALTER TABLE ONLY public.sites
    ADD CONSTRAINT sites_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.therapies
    ADD CONSTRAINT therapies_code_key UNIQUE (code);

ALTER TABLE ONLY public.therapies
    ADD CONSTRAINT therapies_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_email_key UNIQUE (email);

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.visits
    ADD CONSTRAINT visits_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.zones
    ADD CONSTRAINT zones_name_key UNIQUE (name);

ALTER TABLE ONLY public.zones
    ADD CONSTRAINT zones_pkey PRIMARY KEY (id);

CREATE INDEX archived_items_kind_idx ON public.archived_items USING btree (kind, archived_at DESC);

CREATE INDEX archived_items_when_idx ON public.archived_items USING btree (archived_at DESC);

CREATE INDEX calendar_entries_day ON public.calendar_entries USING btree (day);

CREATE INDEX calendar_entries_site ON public.calendar_entries USING btree (site_id) WHERE (site_id IS NOT NULL);

CREATE INDEX calls_answers_idx ON public.calls USING btree (answers_call_id) WHERE (answers_call_id IS NOT NULL);

CREATE INDEX calls_appt_idx ON public.calls USING btree (appointment_at) WHERE (appointment_at IS NOT NULL);

CREATE INDEX calls_callback_at_idx ON public.calls USING btree (callback_at) WHERE (callback_at IS NOT NULL);

CREATE INDEX calls_callback_idx ON public.calls USING btree (callback_on) WHERE (callback_on IS NOT NULL);

CREATE INDEX calls_confirms_idx ON public.calls USING btree (confirms_call_id) WHERE (confirms_call_id IS NOT NULL);

CREATE INDEX calls_site_idx ON public.calls USING btree (site_id, called_at DESC);

CREATE INDEX calls_user_idx ON public.calls USING btree (user_id, called_at DESC);

CREATE INDEX clusters_code_idx ON public.clusters USING btree (code) WHERE active;

CREATE INDEX clusters_rank_idx ON public.clusters USING btree (rank) WHERE (rank IS NOT NULL);

CREATE INDEX conversation_people_user ON public.conversation_people USING btree (user_id);

CREATE INDEX conversation_people_user_conv ON public.conversation_people USING btree (user_id, conversation_id);

CREATE INDEX conversations_dm_a_idx ON public.conversations USING btree (dm_a) WHERE (dm_a IS NOT NULL);

CREATE INDEX conversations_dm_b_idx ON public.conversations USING btree (dm_b) WHERE (dm_b IS NOT NULL);

CREATE UNIQUE INDEX conversations_dm_idx ON public.conversations USING btree (dm_key) WHERE (dm_key IS NOT NULL);

CREATE INDEX conversations_recent_idx ON public.conversations USING btree (last_message_at DESC NULLS LAST);

CREATE UNIQUE INDEX conversations_site_idx ON public.conversations USING btree (site_id) WHERE (site_id IS NOT NULL);

CREATE INDEX cycle_slots_cycle_idx ON public.cycle_slots USING btree (cycle_id);

CREATE INDEX cycle_slots_user_idx ON public.cycle_slots USING btree (user_id) WHERE (user_id IS NOT NULL);

CREATE INDEX data_edits_provider_idx ON public.data_edits USING btree (provider_id, edited_at DESC);

CREATE INDEX data_edits_site_idx ON public.data_edits USING btree (site_id, edited_at DESC);

CREATE INDEX day_plans_cluster_date_idx ON public.day_plans USING btree (cluster_id, plan_date) WHERE (cluster_id IS NOT NULL);

CREATE INDEX day_plans_cycle_idx ON public.day_plans USING btree (cycle_id) WHERE (cycle_id IS NOT NULL);

CREATE INDEX error_log_at_idx ON public.error_log USING btree (at DESC);

CREATE INDEX followup_owners_user_idx ON public.followup_owners USING btree (user_id) WHERE (user_id IS NOT NULL);

CREATE INDEX lead_actions_open_priority_idx ON public.lead_actions USING btree (site_id) WHERE ((action = 'priority'::text) AND (closed_at IS NULL));

CREATE INDEX lead_actions_site_idx ON public.lead_actions USING btree (site_id, created_at DESC);

CREATE INDEX messages_thread_idx ON public.messages USING btree (conversation_id, id DESC);

CREATE INDEX notifications_unread_idx ON public.notifications USING btree (user_id) WHERE (read_at IS NULL);

CREATE INDEX notifications_user_idx ON public.notifications USING btree (user_id, created_at DESC);

CREATE INDEX npi_checks_checked_idx ON public.npi_checks USING btree (checked_at);

CREATE INDEX npi_checks_open_idx ON public.npi_checks USING btree (site_id) WHERE ((verdict = 'differs'::text) AND (resolved IS NULL));

CREATE INDEX plan_acks_at_idx ON public.plan_acks USING btree (acked_at DESC);

CREATE INDEX plan_stops_anchor_idx ON public.plan_stops USING btree (plan_id) WHERE (anchor_at IS NOT NULL);

CREATE INDEX plan_stops_carried_idx ON public.plan_stops USING btree (plan_id) WHERE carried_over;

CREATE INDEX plan_stops_plan_idx ON public.plan_stops USING btree (plan_id);

CREATE INDEX plan_stops_skipped_idx ON public.plan_stops USING btree (site_id) WHERE (status = 'skipped'::text);

CREATE INDEX provider_therapies_hand_idx ON public.provider_therapies USING btree (provider_id) WHERE set_by_hand;

CREATE INDEX provider_therapies_therapy_idx ON public.provider_therapies USING btree (therapy_id);

CREATE INDEX providers_ig_idx ON public.providers USING btree (site_id) WHERE is_ig_relevant;

CREATE INDEX providers_site_idx ON public.providers USING btree (site_id);

CREATE INDEX push_subscriptions_user_idx ON public.push_subscriptions USING btree (user_id);

CREATE INDEX referrals_attributed_user_idx ON public.referrals USING btree (attributed_user_id, received_date DESC);

CREATE INDEX referrals_chase_idx ON public.referrals USING btree (chase_by) WHERE (chase_by IS NOT NULL);

CREATE INDEX referrals_received_idx ON public.referrals USING btree (received_date DESC);

CREATE INDEX referrals_site_date_idx ON public.referrals USING btree (site_id, received_date DESC);

CREATE INDEX referrals_status_idx ON public.referrals USING btree (status, received_date);

CREATE INDEX route_pings_at_idx ON public.route_pings USING btree (at);

CREATE INDEX route_pings_plan_idx ON public.route_pings USING btree (plan_id, at);

CREATE INDEX route_pings_user_at_idx ON public.route_pings USING btree (user_id, at);

CREATE INDEX session_expire_idx ON public.session USING btree (expire);

CREATE INDEX site_address_flags_open_idx ON public.site_address_flags USING btree (raised_at) WHERE (resolved_at IS NULL);

CREATE INDEX site_address_flags_site_idx ON public.site_address_flags USING btree (site_id, raised_at DESC);

CREATE INDEX site_contacts_router_idx ON public.site_contacts USING btree (site_id) WHERE routes_referrals;

CREATE INDEX site_contacts_site_idx ON public.site_contacts USING btree (site_id);

CREATE INDEX site_photos_site_idx ON public.site_photos USING btree (site_id, kind, created_at DESC);

CREATE INDEX site_stage_events_recent_idx ON public.site_stage_events USING btree (created_at DESC) WHERE ((from_stage IS NULL) OR (to_stage > from_stage));

CREATE INDEX site_stage_events_site_idx ON public.site_stage_events USING btree (site_id, created_at DESC);

CREATE INDEX site_stage_events_user_idx ON public.site_stage_events USING btree (user_id, created_at DESC) WHERE (user_id IS NOT NULL);

CREATE INDEX sites_addr_suspect_idx ON public.sites USING btree (addr_suspect_at) WHERE (addr_suspect_at IS NOT NULL);

CREATE INDEX sites_assigned_to_idx ON public.sites USING btree (assigned_to) WHERE (assigned_to IS NOT NULL);

CREATE INDEX sites_cluster_idx ON public.sites USING btree (cluster_id) WHERE (cluster_id IS NOT NULL);

CREATE INDEX sites_discovery_idx ON public.sites USING btree (discovery_flagged_at) WHERE (discovery_flagged_at IS NOT NULL);

CREATE INDEX sites_expects_idx ON public.sites USING btree (expects_referral_at) WHERE (expects_referral_at IS NOT NULL);

CREATE INDEX sites_intel_idx ON public.sites USING btree (intel_verified_at) WHERE active;

CREATE INDEX sites_last_seen_idx ON public.sites USING btree (last_seen_at) WHERE active;

CREATE INDEX sites_lead_idx ON public.sites USING btree (lead) WHERE (lead <> 'none'::public.lead_state);

CREATE INDEX sites_opportunity_score_idx ON public.sites USING btree (opportunity_score DESC NULLS LAST) WHERE active;

CREATE INDEX sites_phone_digits_idx ON public.sites USING btree (regexp_replace(phone, '[^0-9]'::text, ''::text, 'g'::text)) WHERE (phone IS NOT NULL);

CREATE INDEX sites_stage_hold_idx ON public.sites USING btree (stage_hold) WHERE (stage_hold IS NOT NULL);

CREATE INDEX sites_stage_idx ON public.sites USING btree (stage, stage_since) WHERE active;

CREATE INDEX sites_tier_idx ON public.sites USING btree (tier);

CREATE INDEX sites_zone_idx ON public.sites USING btree (zone_id) WHERE active;

CREATE UNIQUE INDEX users_external_idx ON public.users USING btree (auth_provider, external_id) WHERE (external_id IS NOT NULL);

CREATE UNIQUE INDEX users_invite_idx ON public.users USING btree (invite_token) WHERE (invite_token IS NOT NULL);

CREATE INDEX users_present ON public.users USING btree (removed_at) WHERE (removed_at IS NULL);

CREATE INDEX visits_booked_idx ON public.visits USING btree (site_id, next_step_on) WHERE (booked_kind IS NOT NULL);

CREATE INDEX visits_caller_info_idx ON public.visits USING btree (site_id, caller_info) WHERE (caller_info IS NOT NULL);

CREATE INDEX visits_met_who_idx ON public.visits USING btree (met_who) WHERE (met_who IS NOT NULL);

CREATE UNIQUE INDEX visits_one_live_per_user ON public.visits USING btree (user_id) WHERE (status = 'in_progress'::text);

CREATE INDEX visits_site_idx ON public.visits USING btree (site_id, checked_in_at DESC);

CREATE INDEX visits_user_idx ON public.visits USING btree (user_id, checked_in_at DESC);

CREATE INDEX visits_visit_type_idx ON public.visits USING btree (site_id, visit_type) WHERE (visit_type IS NOT NULL);

ALTER TABLE ONLY public.archived_items
    ADD CONSTRAINT archived_items_archived_by_fkey FOREIGN KEY (archived_by) REFERENCES public.users(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.calendar_entries
    ADD CONSTRAINT calendar_entries_created_by_fkey FOREIGN KEY (created_by) REFERENCES public.users(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.calendar_entries
    ADD CONSTRAINT calendar_entries_for_user_id_fkey FOREIGN KEY (for_user_id) REFERENCES public.users(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.calendar_entries
    ADD CONSTRAINT calendar_entries_site_id_fkey FOREIGN KEY (site_id) REFERENCES public.sites(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.calls
    ADD CONSTRAINT calls_answers_call_id_fkey FOREIGN KEY (answers_call_id) REFERENCES public.calls(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.calls
    ADD CONSTRAINT calls_confirms_call_id_fkey FOREIGN KEY (confirms_call_id) REFERENCES public.calls(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.calls
    ADD CONSTRAINT calls_site_id_fkey FOREIGN KEY (site_id) REFERENCES public.sites(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.calls
    ADD CONSTRAINT calls_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.cheat_sheets
    ADD CONSTRAINT cheat_sheets_updated_by_fkey FOREIGN KEY (updated_by) REFERENCES public.users(id);

ALTER TABLE ONLY public.cluster_settings
    ADD CONSTRAINT cluster_settings_built_by_fkey FOREIGN KEY (built_by) REFERENCES public.users(id);

ALTER TABLE ONLY public.clusters
    ADD CONSTRAINT clusters_rank_by_fkey FOREIGN KEY (rank_by) REFERENCES public.users(id);

ALTER TABLE ONLY public.conversation_people
    ADD CONSTRAINT conversation_people_added_by_fkey FOREIGN KEY (added_by) REFERENCES public.users(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.conversation_people
    ADD CONSTRAINT conversation_people_conversation_id_fkey FOREIGN KEY (conversation_id) REFERENCES public.conversations(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.conversation_people
    ADD CONSTRAINT conversation_people_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.conversations
    ADD CONSTRAINT conversations_created_by_fkey FOREIGN KEY (created_by) REFERENCES public.users(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.conversations
    ADD CONSTRAINT conversations_dm_a_fkey FOREIGN KEY (dm_a) REFERENCES public.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.conversations
    ADD CONSTRAINT conversations_dm_b_fkey FOREIGN KEY (dm_b) REFERENCES public.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.conversations
    ADD CONSTRAINT conversations_site_id_fkey FOREIGN KEY (site_id) REFERENCES public.sites(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.cycle_slot_clusters
    ADD CONSTRAINT cycle_slot_clusters_cluster_id_fkey FOREIGN KEY (cluster_id) REFERENCES public.clusters(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.cycle_slot_clusters
    ADD CONSTRAINT cycle_slot_clusters_slot_id_fkey FOREIGN KEY (slot_id) REFERENCES public.cycle_slots(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.cycle_slots
    ADD CONSTRAINT cycle_slots_cycle_id_fkey FOREIGN KEY (cycle_id) REFERENCES public.cycles(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.cycle_slots
    ADD CONSTRAINT cycle_slots_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id);

ALTER TABLE ONLY public.cycles
    ADD CONSTRAINT cycles_created_by_fkey FOREIGN KEY (created_by) REFERENCES public.users(id);

ALTER TABLE ONLY public.data_edits
    ADD CONSTRAINT data_edits_edited_by_fkey FOREIGN KEY (edited_by) REFERENCES public.users(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.data_edits
    ADD CONSTRAINT data_edits_provider_id_fkey FOREIGN KEY (provider_id) REFERENCES public.providers(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.data_edits
    ADD CONSTRAINT data_edits_site_id_fkey FOREIGN KEY (site_id) REFERENCES public.sites(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.day_plans
    ADD CONSTRAINT day_plans_cluster_id_fkey FOREIGN KEY (cluster_id) REFERENCES public.clusters(id);

ALTER TABLE ONLY public.day_plans
    ADD CONSTRAINT day_plans_created_by_fkey FOREIGN KEY (created_by) REFERENCES public.users(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.day_plans
    ADD CONSTRAINT day_plans_cycle_id_fkey FOREIGN KEY (cycle_id) REFERENCES public.cycles(id);

ALTER TABLE ONLY public.day_plans
    ADD CONSTRAINT day_plans_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.day_plans
    ADD CONSTRAINT day_plans_zone_id_fkey FOREIGN KEY (zone_id) REFERENCES public.zones(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.error_log
    ADD CONSTRAINT error_log_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.followup_owners
    ADD CONSTRAINT followup_owners_assigned_by_fkey FOREIGN KEY (assigned_by) REFERENCES public.users(id);

ALTER TABLE ONLY public.followup_owners
    ADD CONSTRAINT followup_owners_site_id_fkey FOREIGN KEY (site_id) REFERENCES public.sites(id);

ALTER TABLE ONLY public.followup_owners
    ADD CONSTRAINT followup_owners_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id);

ALTER TABLE ONLY public.import_batches
    ADD CONSTRAINT import_batches_uploaded_by_fkey FOREIGN KEY (uploaded_by) REFERENCES public.users(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.lead_actions
    ADD CONSTRAINT lead_actions_assigned_to_fkey FOREIGN KEY (assigned_to) REFERENCES public.users(id);

ALTER TABLE ONLY public.lead_actions
    ADD CONSTRAINT lead_actions_closed_by_fkey FOREIGN KEY (closed_by) REFERENCES public.users(id);

ALTER TABLE ONLY public.lead_actions
    ADD CONSTRAINT lead_actions_created_by_fkey FOREIGN KEY (created_by) REFERENCES public.users(id);

ALTER TABLE ONLY public.lead_actions
    ADD CONSTRAINT lead_actions_site_id_fkey FOREIGN KEY (site_id) REFERENCES public.sites(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.message_reads
    ADD CONSTRAINT message_reads_conversation_id_fkey FOREIGN KEY (conversation_id) REFERENCES public.conversations(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.message_reads
    ADD CONSTRAINT message_reads_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.messages
    ADD CONSTRAINT messages_conversation_id_fkey FOREIGN KEY (conversation_id) REFERENCES public.conversations(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.messages
    ADD CONSTRAINT messages_deleted_by_fkey FOREIGN KEY (deleted_by) REFERENCES public.users(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.messages
    ADD CONSTRAINT messages_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.notifications
    ADD CONSTRAINT notifications_actor_id_fkey FOREIGN KEY (actor_id) REFERENCES public.users(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.notifications
    ADD CONSTRAINT notifications_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.npi_checks
    ADD CONSTRAINT npi_checks_resolved_by_fkey FOREIGN KEY (resolved_by) REFERENCES public.users(id);

ALTER TABLE ONLY public.npi_checks
    ADD CONSTRAINT npi_checks_site_id_fkey FOREIGN KEY (site_id) REFERENCES public.sites(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.plan_acks
    ADD CONSTRAINT plan_acks_acked_by_fkey FOREIGN KEY (acked_by) REFERENCES public.users(id);

ALTER TABLE ONLY public.plan_acks
    ADD CONSTRAINT plan_acks_plan_id_fkey FOREIGN KEY (plan_id) REFERENCES public.day_plans(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.plan_stops
    ADD CONSTRAINT plan_stops_plan_id_fkey FOREIGN KEY (plan_id) REFERENCES public.day_plans(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.plan_stops
    ADD CONSTRAINT plan_stops_site_id_fkey FOREIGN KEY (site_id) REFERENCES public.sites(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.provider_therapies
    ADD CONSTRAINT provider_therapies_provider_id_fkey FOREIGN KEY (provider_id) REFERENCES public.providers(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.provider_therapies
    ADD CONSTRAINT provider_therapies_set_by_fkey FOREIGN KEY (set_by) REFERENCES public.users(id);

ALTER TABLE ONLY public.provider_therapies
    ADD CONSTRAINT provider_therapies_therapy_id_fkey FOREIGN KEY (therapy_id) REFERENCES public.therapies(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.providers
    ADD CONSTRAINT providers_site_id_fkey FOREIGN KEY (site_id) REFERENCES public.sites(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.push_subscriptions
    ADD CONSTRAINT push_subscriptions_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.referrals
    ADD CONSTRAINT referrals_attributed_call_id_fkey FOREIGN KEY (attributed_call_id) REFERENCES public.calls(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.referrals
    ADD CONSTRAINT referrals_attributed_user_id_fkey FOREIGN KEY (attributed_user_id) REFERENCES public.users(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.referrals
    ADD CONSTRAINT referrals_attributed_visit_id_fkey FOREIGN KEY (attributed_visit_id) REFERENCES public.visits(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.referrals
    ADD CONSTRAINT referrals_logged_by_fkey FOREIGN KEY (logged_by) REFERENCES public.users(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.referrals
    ADD CONSTRAINT referrals_provider_id_fkey FOREIGN KEY (provider_id) REFERENCES public.providers(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.referrals
    ADD CONSTRAINT referrals_site_id_fkey FOREIGN KEY (site_id) REFERENCES public.sites(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.referrals
    ADD CONSTRAINT referrals_status_changed_by_fkey FOREIGN KEY (status_changed_by) REFERENCES public.users(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.rep_positions
    ADD CONSTRAINT rep_positions_heading_to_fkey FOREIGN KEY (heading_to) REFERENCES public.sites(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.rep_positions
    ADD CONSTRAINT rep_positions_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.route_pings
    ADD CONSTRAINT route_pings_plan_id_fkey FOREIGN KEY (plan_id) REFERENCES public.day_plans(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.route_pings
    ADD CONSTRAINT route_pings_stop_id_fkey FOREIGN KEY (stop_id) REFERENCES public.plan_stops(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.route_pings
    ADD CONSTRAINT route_pings_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.site_address_flags
    ADD CONSTRAINT site_address_flags_raised_by_fkey FOREIGN KEY (raised_by) REFERENCES public.users(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.site_address_flags
    ADD CONSTRAINT site_address_flags_resolved_by_fkey FOREIGN KEY (resolved_by) REFERENCES public.users(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.site_address_flags
    ADD CONSTRAINT site_address_flags_site_id_fkey FOREIGN KEY (site_id) REFERENCES public.sites(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.site_address_flags
    ADD CONSTRAINT site_address_flags_stop_id_fkey FOREIGN KEY (stop_id) REFERENCES public.plan_stops(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.site_contacts
    ADD CONSTRAINT site_contacts_created_by_fkey FOREIGN KEY (created_by) REFERENCES public.users(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.site_contacts
    ADD CONSTRAINT site_contacts_site_id_fkey FOREIGN KEY (site_id) REFERENCES public.sites(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.site_photos
    ADD CONSTRAINT site_photos_site_id_fkey FOREIGN KEY (site_id) REFERENCES public.sites(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.site_photos
    ADD CONSTRAINT site_photos_taken_by_fkey FOREIGN KEY (taken_by) REFERENCES public.users(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.site_stage_events
    ADD CONSTRAINT site_stage_events_call_id_fkey FOREIGN KEY (call_id) REFERENCES public.calls(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.site_stage_events
    ADD CONSTRAINT site_stage_events_referral_id_fkey FOREIGN KEY (referral_id) REFERENCES public.referrals(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.site_stage_events
    ADD CONSTRAINT site_stage_events_site_id_fkey FOREIGN KEY (site_id) REFERENCES public.sites(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.site_stage_events
    ADD CONSTRAINT site_stage_events_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.site_stage_events
    ADD CONSTRAINT site_stage_events_visit_id_fkey FOREIGN KEY (visit_id) REFERENCES public.visits(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.sites
    ADD CONSTRAINT sites_addr_suspect_by_fkey FOREIGN KEY (addr_suspect_by) REFERENCES public.users(id);

ALTER TABLE ONLY public.sites
    ADD CONSTRAINT sites_assigned_by_fkey FOREIGN KEY (assigned_by) REFERENCES public.users(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.sites
    ADD CONSTRAINT sites_assigned_to_fkey FOREIGN KEY (assigned_to) REFERENCES public.users(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.sites
    ADD CONSTRAINT sites_cluster_id_fkey FOREIGN KEY (cluster_id) REFERENCES public.clusters(id);

ALTER TABLE ONLY public.sites
    ADD CONSTRAINT sites_discovery_cleared_by_fkey FOREIGN KEY (discovery_cleared_by) REFERENCES public.users(id);

ALTER TABLE ONLY public.sites
    ADD CONSTRAINT sites_expects_referral_by_fkey FOREIGN KEY (expects_referral_by) REFERENCES public.users(id);

ALTER TABLE ONLY public.sites
    ADD CONSTRAINT sites_intel_by_fkey FOREIGN KEY (intel_by) REFERENCES public.users(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.sites
    ADD CONSTRAINT sites_intro_emailed_by_fkey FOREIGN KEY (intro_emailed_by) REFERENCES public.users(id);

ALTER TABLE ONLY public.sites
    ADD CONSTRAINT sites_last_seen_batch_fkey FOREIGN KEY (last_seen_batch) REFERENCES public.import_batches(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.sites
    ADD CONSTRAINT sites_lead_by_fkey FOREIGN KEY (lead_by) REFERENCES public.users(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.sites
    ADD CONSTRAINT sites_qual_by_fkey FOREIGN KEY (qual_by) REFERENCES public.users(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.sites
    ADD CONSTRAINT sites_stage_hold_by_fkey FOREIGN KEY (stage_hold_by) REFERENCES public.users(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.sites
    ADD CONSTRAINT sites_zone_id_fkey FOREIGN KEY (zone_id) REFERENCES public.zones(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_removed_by_fkey FOREIGN KEY (removed_by) REFERENCES public.users(id);

ALTER TABLE ONLY public.visits
    ADD CONSTRAINT visits_plan_id_fkey FOREIGN KEY (plan_id) REFERENCES public.day_plans(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.visits
    ADD CONSTRAINT visits_site_id_fkey FOREIGN KEY (site_id) REFERENCES public.sites(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.visits
    ADD CONSTRAINT visits_stop_id_fkey FOREIGN KEY (stop_id) REFERENCES public.plan_stops(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.visits
    ADD CONSTRAINT visits_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE RESTRICT;
