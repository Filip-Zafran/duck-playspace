import pkg from 'pg';
const { Pool } = pkg;

const databaseUrl = process.env.DATABASE_URL?.trim();
let connectionString = databaseUrl;

// Convert postgres:// to postgresql:// for modern drivers
if (connectionString && connectionString.startsWith('postgres://')) {
  connectionString = connectionString.replace('postgres://', 'postgresql://');
}

// Fall back to individual DB_* env vars if DATABASE_URL not set
if (!connectionString) {
  const requiredVariables = ['DB_USER', 'DB_PASSWORD', 'DB_HOST', 'DB_PORT', 'DB_NAME'];
  const missingVariables = requiredVariables.filter((name) => !process.env[name]);

  if (missingVariables.length > 0) {
    throw new Error(
      `Database configuration is missing. Set DATABASE_URL or all of: ${requiredVariables.join(', ')}`
    );
  }

  connectionString = `postgresql://${process.env.DB_USER}:${process.env.DB_PASSWORD}@${process.env.DB_HOST}:${process.env.DB_PORT}/${process.env.DB_NAME}`;
}

const pool = new Pool({
  connectionString,
  // Render services expose RENDER_SERVICE_ID. Keep local database connections
  // unencrypted while allowing Render Postgres' internal URL to use TLS.
  ssl: process.env.RENDER_SERVICE_ID ? { rejectUnauthorized: false } : false,
  connectionTimeoutMillis: 5000,
  idleTimeoutMillis: 30000
});

export async function initializeDatabase() {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS app_sessions (
        sid TEXT PRIMARY KEY,
        sess JSONB NOT NULL,
        expire TIMESTAMPTZ NOT NULL
      )
    `);
    await pool.query('CREATE INDEX IF NOT EXISTS app_sessions_expire_idx ON app_sessions (expire)');
    await pool.query('DELETE FROM app_sessions WHERE expire <= NOW()');

    await pool.query(`
      CREATE TABLE IF NOT EXISTS imported_data (
        id SERIAL PRIMARY KEY,
        data JSONB NOT NULL,
        data_hash VARCHAR(64) UNIQUE NOT NULL,
        imported_at TIMESTAMP DEFAULT NOW()
      )
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS polls (
        id VARCHAR(36) PRIMARY KEY,
        admin_token VARCHAR(32) UNIQUE NOT NULL,
        title VARCHAR(255) NOT NULL,
        description TEXT,
        duration VARCHAR(255),
        expected INTEGER DEFAULT 0,
        date1 VARCHAR(255) NOT NULL,
        time1 VARCHAR(5),
        date2 VARCHAR(255) NOT NULL,
        time2 VARCHAR(5),
        date3 VARCHAR(255) NOT NULL,
        time3 VARCHAR(5),
        timer_end TIMESTAMP,
        about_section TEXT,
        participation_section TEXT,
        important_section TEXT,
        faq_link VARCHAR(500),
        faq_title VARCHAR(255) DEFAULT 'Read the FAQs',
        is_closed BOOLEAN DEFAULT FALSE,
        created_at TIMESTAMP DEFAULT NOW()
      )
    `);

    // Add missing columns if they don't exist
    const columnChecks = [
      { column: 'about_section', type: 'TEXT' },
      { column: 'participation_section', type: 'TEXT' },
      { column: 'important_section', type: 'TEXT' },
      { column: 'faq_link', type: 'VARCHAR(500)' },
      { column: 'faq_title', type: 'VARCHAR(255)' },
      { column: 'location', type: 'VARCHAR(255)' },
      { column: 'availability_config', type: 'JSONB' },
      { column: 'is_closed', type: 'BOOLEAN DEFAULT FALSE' }
    ];

    for (const { column, type } of columnChecks) {
      try {
        await pool.query(`
          ALTER TABLE polls ADD COLUMN ${column} ${type}
          ${column === 'faq_title' ? "DEFAULT 'Read the FAQs'" : ''}
        `);
        console.log(`Added column ${column} to polls table`);
      } catch (err) {
        // Column likely already exists
        if (!err.message.includes('already exists')) {
          console.log(`Column ${column} already exists or other error: ${err.message}`);
        }
      }
    }

    await pool.query(`
      CREATE TABLE IF NOT EXISTS votes (
        id SERIAL PRIMARY KEY,
        poll_id VARCHAR(36) REFERENCES polls(id) ON DELETE CASCADE,
        voter_name VARCHAR(255),
        voter_email VARCHAR(255),
        choice VARCHAR(50),
        location_choice VARCHAR(255),
        submitted_at TIMESTAMP DEFAULT NOW()
      )
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS january_availability (
        id SERIAL PRIMARY KEY,
        respondent_name VARCHAR(120) NOT NULL,
        respondent_email VARCHAR(254) NOT NULL DEFAULT '',
        respondent_key VARCHAR(120) NOT NULL UNIQUE,
        availability JSONB NOT NULL,
        submitted_at TIMESTAMP NOT NULL DEFAULT NOW()
      )
    `);
    await pool.query(`ALTER TABLE january_availability ADD COLUMN IF NOT EXISTS respondent_email VARCHAR(254) NOT NULL DEFAULT ''`);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS feedback_forms (
        id VARCHAR(36) PRIMARY KEY,
        title VARCHAR(255) NOT NULL,
        description TEXT,
        event_name VARCHAR(255),
        submission_message TEXT,
        results_share_token VARCHAR(64) UNIQUE,
        is_anonymous BOOLEAN DEFAULT TRUE,
        questions JSONB NOT NULL DEFAULT '[]'::jsonb,
        timer_end TIMESTAMP,
        is_closed BOOLEAN DEFAULT FALSE,
        created_at TIMESTAMP DEFAULT NOW()
      )
    `);

    const feedbackColumnChecks = [
      { column: 'event_name', type: 'VARCHAR(255)' },
      { column: 'submission_message', type: 'TEXT' },
      { column: 'results_share_token', type: 'VARCHAR(64) UNIQUE' }
    ];
    for (const { column, type } of feedbackColumnChecks) {
      try {
        await pool.query(`ALTER TABLE feedback_forms ADD COLUMN ${column} ${type}`);
      } catch (err) {
        if (!err.message.includes('already exists')) {
          console.log(`Could not add feedback column ${column}: ${err.message}`);
        }
      }
    }

    await pool.query(`
      CREATE TABLE IF NOT EXISTS feedback_responses (
        id SERIAL PRIMARY KEY,
        feedback_id VARCHAR(36) REFERENCES feedback_forms(id) ON DELETE CASCADE,
        respondent_name VARCHAR(255),
        respondent_email VARCHAR(255),
        answers JSONB NOT NULL DEFAULT '{}'::jsonb,
        submitted_at TIMESTAMP DEFAULT NOW()
      )
    `);

    // Add missing columns if they don't exist
    const voteColumnChecks = [
      { column: 'location_choice', type: 'VARCHAR(255)' },
      { column: 'voter_email', type: 'VARCHAR(255)' }
    ];

    for (const { column, type } of voteColumnChecks) {
      try {
        await pool.query(`ALTER TABLE votes ADD COLUMN ${column} ${type}`);
        console.log(`Added ${column} column to votes table`);
      } catch (err) {
        if (!err.message.includes('already exists')) {
          console.log(`${column} column already exists or other error: ${err.message}`);
        }
      }
    }

    // Create events table
    await pool.query(`
      CREATE TABLE IF NOT EXISTS events (
        id SERIAL PRIMARY KEY,
        name VARCHAR(255) NOT NULL UNIQUE,
        external_event_id VARCHAR(120),
        date VARCHAR(255),
        participation_fee DECIMAL(10, 2) NOT NULL DEFAULT 5,
        event_type VARCHAR(100),
        is_failed BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      )
    `);

    await pool.query(`ALTER TABLE events ADD COLUMN IF NOT EXISTS participation_fee DECIMAL(10, 2) NOT NULL DEFAULT 5`);
    await pool.query(`ALTER TABLE events ADD COLUMN IF NOT EXISTS external_event_id VARCHAR(120)`);
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS events_external_event_id_unique ON events(external_event_id) WHERE external_event_id IS NOT NULL`);
    await pool.query(`ALTER TABLE events ADD COLUMN IF NOT EXISTS event_type VARCHAR(100)`);
    await pool.query(`ALTER TABLE events ADD COLUMN IF NOT EXISTS event_category VARCHAR(24) NOT NULL DEFAULT 'other'`);
    await pool.query(`ALTER TABLE events DROP CONSTRAINT IF EXISTS events_event_category_check`);
    await pool.query(`ALTER TABLE events ADD CONSTRAINT events_event_category_check CHECK (event_category IN ('dda_group','external_group','other'))`);
    await pool.query(`ALTER TABLE events ADD COLUMN IF NOT EXISTS is_failed BOOLEAN NOT NULL DEFAULT FALSE`);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS poll_invitees (
        id BIGSERIAL PRIMARY KEY,
        poll_id VARCHAR(36) NOT NULL REFERENCES polls(id) ON DELETE CASCADE,
        event_id INTEGER REFERENCES events(id) ON DELETE SET NULL,
        participant_email VARCHAR(255) NOT NULL,
        participant_name VARCHAR(255),
        access_token VARCHAR(64) NOT NULL UNIQUE,
        responded_at TIMESTAMP,
        created_at TIMESTAMP NOT NULL DEFAULT NOW(),
        UNIQUE (poll_id, participant_email)
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS poll_invitees_poll_status_idx ON poll_invitees(poll_id, responded_at)`);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS poll_invitee_actions (
        id BIGSERIAL PRIMARY KEY,
        poll_id VARCHAR(36) NOT NULL REFERENCES polls(id) ON DELETE CASCADE,
        participant_email VARCHAR(255) NOT NULL,
        action_key VARCHAR(120) NOT NULL,
        clicked_at TIMESTAMP NOT NULL DEFAULT NOW()
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS poll_invitee_actions_poll_email_idx ON poll_invitee_actions(poll_id, LOWER(participant_email), clicked_at)`);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS ctrl_alt_date_campaigns (
        id VARCHAR(36) PRIMARY KEY,
        title VARCHAR(255) NOT NULL,
        created_at TIMESTAMP NOT NULL DEFAULT NOW()
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS ctrl_alt_date_invitees (
        id BIGSERIAL PRIMARY KEY,
        campaign_id VARCHAR(36) NOT NULL REFERENCES ctrl_alt_date_campaigns(id) ON DELETE CASCADE,
        email VARCHAR(255) NOT NULL,
        name VARCHAR(255),
        access_token VARCHAR(64) NOT NULL UNIQUE,
        response VARCHAR(8) CHECK (response IN ('yes', 'no')),
        responded_at TIMESTAMP,
        created_at TIMESTAMP NOT NULL DEFAULT NOW(),
        UNIQUE (campaign_id, email)
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS ctrl_alt_date_invitees_campaign_idx ON ctrl_alt_date_invitees(campaign_id, response)`);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS poll_response_history (
        id BIGSERIAL PRIMARY KEY,
        poll_id VARCHAR(36) NOT NULL REFERENCES polls(id) ON DELETE CASCADE,
        participant_email VARCHAR(255) NOT NULL,
        choices JSONB NOT NULL DEFAULT '[]'::jsonb,
        submitted_at TIMESTAMP NOT NULL DEFAULT NOW()
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS participant_workflow_consent (
        participant_email VARCHAR(255) PRIMARY KEY,
        consent_version VARCHAR(80) NOT NULL,
        consent_text TEXT NOT NULL,
        agreed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        source_poll_id VARCHAR(36) REFERENCES polls(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS participant_invitation_preferences (
        participant_email VARCHAR(255) PRIMARY KEY,
        future_invites_unsubscribed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        source_poll_id VARCHAR(36) REFERENCES polls(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS meetup_runs (
        id UUID PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        group_type VARCHAR(20) NOT NULL CHECK (group_type IN ('straight', 'queer')),
        relationship_style VARCHAR(20) NOT NULL CHECK (relationship_style IN ('mono', 'poly_enm')),
        intention_set JSONB NOT NULL DEFAULT '[]'::jsonb,
        target_size INTEGER NOT NULL DEFAULT 8 CHECK (target_size = 8),
        event_at TIMESTAMPTZ,
        status VARCHAR(20) NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'paused', 'failed', 'cancelled', 'completed')),
        current_step VARCHAR(80) NOT NULL DEFAULT 'candidate_matching',
        resume_status VARCHAR(20),
        paused_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS meetup_run_members (
        id BIGSERIAL PRIMARY KEY,
        run_id UUID NOT NULL REFERENCES meetup_runs(id) ON DELETE CASCADE,
        imported_data_id INTEGER NOT NULL REFERENCES imported_data(id) ON DELETE RESTRICT,
        participant_email VARCHAR(255) NOT NULL,
        seat_role VARCHAR(20) NOT NULL DEFAULT 'initial' CHECK (seat_role IN ('initial', 'replacement')),
        candidate_rank INTEGER,
        seat_status VARCHAR(20) NOT NULL DEFAULT 'candidate' CHECK (seat_status IN ('candidate', 'invited', 'accepted', 'declined', 'confirmed', 'cancelled', 'waitlisted')),
        invitation_round INTEGER NOT NULL DEFAULT 0,
        response_deadline TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (run_id, imported_data_id)
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS meetup_run_members_run_status_idx ON meetup_run_members(run_id, seat_status, candidate_rank)`);
    await pool.query(`ALTER TABLE meetup_run_members ADD COLUMN IF NOT EXISTS attended BOOLEAN`);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS meetup_run_payments (
        id BIGSERIAL PRIMARY KEY,
        run_id UUID NOT NULL REFERENCES meetup_runs(id) ON DELETE CASCADE,
        member_id BIGINT NOT NULL REFERENCES meetup_run_members(id) ON DELETE CASCADE,
        status VARCHAR(16) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','paid','unpaid','cancelled')),
        amount_cents INTEGER CHECK (amount_cents IS NULL OR amount_cents >= 0),
        currency VARCHAR(3),
        deadline_at TIMESTAMPTZ,
        paid_at TIMESTAMPTZ,
        recorded_by VARCHAR(255),
        notes TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (run_id, member_id)
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS meetup_run_payments_deadline_idx ON meetup_run_payments(run_id, status, deadline_at)`);
    await pool.query(`ALTER TABLE meetup_runs ADD COLUMN IF NOT EXISTS initial_voting_deadline TIMESTAMPTZ`);
    await pool.query(`ALTER TABLE meetup_runs ADD COLUMN IF NOT EXISTS venue_preference_tally JSONB NOT NULL DEFAULT '{}'::jsonb`);
    await pool.query(`ALTER TABLE meetup_runs ADD COLUMN IF NOT EXISTS venue_type VARCHAR(30)`);
    await pool.query(`ALTER TABLE meetup_runs ADD COLUMN IF NOT EXISTS venue_district VARCHAR(120)`);
    await pool.query(`ALTER TABLE meetup_runs ADD COLUMN IF NOT EXISTS venue_name VARCHAR(255)`);
    await pool.query(`ALTER TABLE meetup_runs ADD COLUMN IF NOT EXISTS venue_address TEXT`);
    await pool.query(`ALTER TABLE meetup_runs ADD COLUMN IF NOT EXISTS venue_details TEXT`);
    await pool.query(`ALTER TABLE meetup_runs ADD COLUMN IF NOT EXISTS venue_confirmed_at TIMESTAMPTZ`);
    await pool.query(`ALTER TABLE meetup_run_members ADD COLUMN IF NOT EXISTS venue_preference VARCHAR(80)`);
    await pool.query(`
      UPDATE meetup_run_members m SET venue_preference = COALESCE(p.data->>'Venue Preferences', p.data->>'Venue Preference', p.data->>'venue preferences')
      FROM imported_data p WHERE p.id = m.imported_data_id AND m.venue_preference IS NULL
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS meetup_run_quiz_access (
        id BIGSERIAL PRIMARY KEY,
        run_id UUID NOT NULL REFERENCES meetup_runs(id) ON DELETE CASCADE,
        member_id BIGINT NOT NULL REFERENCES meetup_run_members(id) ON DELETE CASCADE,
        token_hash CHAR(64) NOT NULL UNIQUE,
        token_ciphertext TEXT NOT NULL,
        passed_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (run_id, member_id)
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS meetup_run_feedback_requests (
        id BIGSERIAL PRIMARY KEY,
        run_id UUID NOT NULL REFERENCES meetup_runs(id) ON DELETE CASCADE,
        member_id BIGINT NOT NULL REFERENCES meetup_run_members(id) ON DELETE CASCADE,
        token_hash CHAR(64) NOT NULL UNIQUE,
        token_ciphertext TEXT NOT NULL,
        requested_options TEXT[] NOT NULL DEFAULT '{}',
        submitted_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (run_id, member_id)
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS meetup_run_time_slots (
        id BIGSERIAL PRIMARY KEY,
        run_id UUID NOT NULL REFERENCES meetup_runs(id) ON DELETE CASCADE,
        slot_at TIMESTAMPTZ NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (run_id, slot_at)
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS meetup_run_time_slots_run_idx ON meetup_run_time_slots(run_id, slot_at)`);
    await pool.query(`ALTER TABLE meetup_runs ADD COLUMN IF NOT EXISTS selected_slot_id BIGINT`);
    await pool.query(`ALTER TABLE meetup_runs ADD COLUMN IF NOT EXISTS automation_processed_at TIMESTAMPTZ`);
    await pool.query(`
      DO $$ BEGIN
        ALTER TABLE meetup_runs ADD CONSTRAINT meetup_runs_selected_slot_fk
          FOREIGN KEY (selected_slot_id) REFERENCES meetup_run_time_slots(id) ON DELETE RESTRICT;
      EXCEPTION WHEN duplicate_object THEN NULL; END $$
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS meetup_run_invitations (
        id UUID PRIMARY KEY,
        run_id UUID NOT NULL REFERENCES meetup_runs(id) ON DELETE CASCADE,
        member_id BIGINT NOT NULL REFERENCES meetup_run_members(id) ON DELETE CASCADE,
        email_type VARCHAR(10) NOT NULL CHECK (email_type IN ('email1', 'email2', 'email3')),
        round INTEGER NOT NULL DEFAULT 1 CHECK (round > 0),
        token_hash CHAR(64) NOT NULL UNIQUE,
        sent_at TIMESTAMPTZ,
        deadline_at TIMESTAMPTZ,
        expires_at TIMESTAMPTZ,
        revoked_at TIMESTAMPTZ,
        fixed_slot_id BIGINT REFERENCES meetup_run_time_slots(id) ON DELETE RESTRICT,
        response_status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (response_status IN ('pending', 'responded', 'declined', 'late')),
        responded_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (member_id, email_type, round),
        CHECK ((deadline_at IS NULL AND expires_at IS NULL) OR (deadline_at IS NOT NULL AND expires_at IS NOT NULL AND expires_at > deadline_at))
      )
    `);
    await pool.query(`ALTER TABLE meetup_run_invitations ALTER COLUMN deadline_at DROP NOT NULL`);
    await pool.query(`ALTER TABLE meetup_run_invitations ALTER COLUMN expires_at DROP NOT NULL`);
    await pool.query(`ALTER TABLE meetup_run_invitations ADD COLUMN IF NOT EXISTS sent_at TIMESTAMPTZ`);
    await pool.query(`ALTER TABLE meetup_run_invitations ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMPTZ`);
    await pool.query(`ALTER TABLE meetup_run_invitations ADD COLUMN IF NOT EXISTS token_ciphertext TEXT`);
    await pool.query(`ALTER TABLE meetup_run_invitations ADD COLUMN IF NOT EXISTS reminder_sent_at TIMESTAMPTZ`);
    await pool.query(`ALTER TABLE meetup_run_invitations DROP CONSTRAINT IF EXISTS meetup_run_invitations_response_status_check`);
    await pool.query(`ALTER TABLE meetup_run_invitations ADD CONSTRAINT meetup_run_invitations_response_status_check CHECK (response_status IN ('pending', 'responded', 'declined', 'late', 'expired'))`);
    await pool.query(`CREATE INDEX IF NOT EXISTS meetup_run_invitations_run_deadline_idx ON meetup_run_invitations(run_id, deadline_at, response_status)`);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS meetup_run_votes (
        id BIGSERIAL PRIMARY KEY,
        invitation_id UUID NOT NULL REFERENCES meetup_run_invitations(id) ON DELETE CASCADE,
        slot_id BIGINT NOT NULL REFERENCES meetup_run_time_slots(id) ON DELETE RESTRICT,
        selected_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (invitation_id, slot_id)
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS meetup_run_response_history (
        id BIGSERIAL PRIMARY KEY,
        invitation_id UUID NOT NULL REFERENCES meetup_run_invitations(id) ON DELETE CASCADE,
        response_type VARCHAR(30) NOT NULL,
        choices JSONB NOT NULL DEFAULT '[]'::jsonb,
        consent_accepted BOOLEAN NOT NULL DEFAULT FALSE,
        is_late BOOLEAN NOT NULL DEFAULT FALSE,
        vote_counted BOOLEAN NOT NULL DEFAULT FALSE,
        submitted_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS meetup_run_response_history_invite_idx ON meetup_run_response_history(invitation_id, submitted_at DESC)`);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS meetup_email_templates (
        id BIGSERIAL PRIMARY KEY,
        email_type VARCHAR(10) NOT NULL CHECK (email_type IN ('email1','email2','email3','email4','email5','email6','email7','email8','email9','email10','email11')),
        version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
        subject TEXT NOT NULL DEFAULT '',
        body_text TEXT NOT NULL DEFAULT '',
        status VARCHAR(12) NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','approved','retired')),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (email_type, version)
      )
    `);
    for (let number = 1; number <= 11; number++) {
      const emailType = `email${number}`;
      await pool.query(`
        INSERT INTO meetup_email_templates (email_type, version, subject, body_text, status)
        VALUES ($1, 1, $2, $3, 'draft') ON CONFLICT (email_type, version) DO NOTHING
      `, [emailType, `Email ${number} — subject to be defined`, `Email ${number} content placeholder. Add and approve the final email copy before enabling sends.`]);
    }
    await pool.query(`
      CREATE TABLE IF NOT EXISTS meetup_email_outbox (
        id UUID PRIMARY KEY,
        event_key VARCHAR(180) NOT NULL UNIQUE,
        run_id UUID NOT NULL REFERENCES meetup_runs(id) ON DELETE CASCADE,
        invitation_id UUID NOT NULL REFERENCES meetup_run_invitations(id) ON DELETE CASCADE,
        email_type VARCHAR(10) NOT NULL,
        recipient VARCHAR(255) NOT NULL,
        template_version INTEGER NOT NULL,
        encrypted_payload TEXT NOT NULL,
        status VARCHAR(16) NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','sending','sent','delivered','failed','bounced')),
        provider_message_id VARCHAR(255),
        attempt_count INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        sent_at TIMESTAMPTZ,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS meetup_email_outbox_run_idx ON meetup_email_outbox(run_id, created_at DESC)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS meetup_email_outbox_status_idx ON meetup_email_outbox(status, created_at)`);
    await pool.query(`ALTER TABLE participant_workflow_consent ADD COLUMN IF NOT EXISTS source_run_id UUID REFERENCES meetup_runs(id) ON DELETE SET NULL`);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS meetup_run_activity (
        id BIGSERIAL PRIMARY KEY,
        run_id UUID NOT NULL REFERENCES meetup_runs(id) ON DELETE CASCADE,
        action_type VARCHAR(80) NOT NULL,
        actor VARCHAR(255),
        participant_email VARCHAR(255),
        details JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS meetup_run_activity_run_time_idx ON meetup_run_activity(run_id, created_at DESC)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS poll_response_history_poll_email_idx ON poll_response_history(poll_id, LOWER(participant_email), submitted_at)`);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS poll_email_log (
        id BIGSERIAL PRIMARY KEY,
        poll_id VARCHAR(36) NOT NULL REFERENCES polls(id) ON DELETE CASCADE,
        status_filter VARCHAR(30) NOT NULL CHECK (status_filter IN ('all', 'responded', 'cannot_attend', 'no_response')),
        recipient_emails JSONB NOT NULL DEFAULT '[]'::jsonb,
        recorded_at TIMESTAMP NOT NULL DEFAULT NOW()
      )
    `);

    // Create event_participation table
    await pool.query(`
      CREATE TABLE IF NOT EXISTS event_participation (
        id SERIAL PRIMARY KEY,
        event_id INTEGER REFERENCES events(id) ON DELETE CASCADE,
        email VARCHAR(255) NOT NULL,
        invited BOOLEAN DEFAULT FALSE,
        invitation_date TIMESTAMP,
        responded BOOLEAN DEFAULT FALSE,
        response_date TIMESTAMP,
        status VARCHAR(50) DEFAULT 'waiting',
        attended BOOLEAN DEFAULT FALSE,
        paid BOOLEAN DEFAULT FALSE,
        amount DECIMAL(10, 2) DEFAULT 0,
        payment_date TIMESTAMP,
        free_entry BOOLEAN DEFAULT FALSE,
        referral BOOLEAN DEFAULT FALSE,
        notes TEXT,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW(),
        UNIQUE(event_id, email)
      )
    `);
    await pool.query(`ALTER TABLE event_participation ADD COLUMN IF NOT EXISTS invitation_date TIMESTAMP`);

    // Per-participant date-night outcomes, keyed to an event and participant.
    await pool.query(`
      CREATE TABLE IF NOT EXISTS date_stats (
        id SERIAL PRIMARY KEY,
        event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        participant_email VARCHAR(255) NOT NULL,
        attended BOOLEAN DEFAULT NULL,
        likes_given INTEGER NOT NULL DEFAULT 0 CHECK (likes_given >= 0),
        likes_received INTEGER NOT NULL DEFAULT 0 CHECK (likes_received >= 0),
        romantic_likes_given INTEGER NOT NULL DEFAULT 0 CHECK (romantic_likes_given >= 0),
        social_likes_given INTEGER NOT NULL DEFAULT 0 CHECK (social_likes_given >= 0),
        romantic_likes_received INTEGER NOT NULL DEFAULT 0 CHECK (romantic_likes_received >= 0),
        social_likes_received INTEGER NOT NULL DEFAULT 0 CHECK (social_likes_received >= 0),
        romantic_matches INTEGER NOT NULL DEFAULT 0 CHECK (romantic_matches >= 0),
        social_matches INTEGER NOT NULL DEFAULT 0 CHECK (social_matches >= 0),
        total_matches INTEGER CHECK (total_matches IS NULL OR total_matches >= 0),
        romantic_matches_names JSONB NOT NULL DEFAULT '[]'::jsonb,
        social_matches_names JSONB NOT NULL DEFAULT '[]'::jsonb,
        notes TEXT,
        created_at TIMESTAMP NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
        UNIQUE(event_id, participant_email)
      )
    `);

    // Older installations already have date_stats; add the new like categories safely.
    await pool.query(`
      ALTER TABLE date_stats
        ALTER COLUMN attended DROP NOT NULL,
        ALTER COLUMN attended DROP DEFAULT,
        ADD COLUMN IF NOT EXISTS romantic_likes_given INTEGER NOT NULL DEFAULT 0 CHECK (romantic_likes_given >= 0),
        ADD COLUMN IF NOT EXISTS social_likes_given INTEGER NOT NULL DEFAULT 0 CHECK (social_likes_given >= 0),
        ADD COLUMN IF NOT EXISTS romantic_likes_received INTEGER NOT NULL DEFAULT 0 CHECK (romantic_likes_received >= 0),
        ADD COLUMN IF NOT EXISTS social_likes_received INTEGER NOT NULL DEFAULT 0 CHECK (social_likes_received >= 0),
        ADD COLUMN IF NOT EXISTS total_matches INTEGER CHECK (total_matches IS NULL OR total_matches >= 0),
        ADD COLUMN IF NOT EXISTS romantic_matches_names JSONB NOT NULL DEFAULT '[]'::jsonb,
        ADD COLUMN IF NOT EXISTS social_matches_names JSONB NOT NULL DEFAULT '[]'::jsonb
    `);

    // Create participant_metadata table
    await pool.query(`
      CREATE TABLE IF NOT EXISTS participant_metadata (
        email VARCHAR(255) PRIMARY KEY,
        status VARCHAR(50) DEFAULT 'Active',
        phone VARCHAR(20),
        tags JSONB DEFAULT '[]',
        internal_notes TEXT,
        reported BOOLEAN NOT NULL DEFAULT FALSE,
        total_attended INTEGER DEFAULT 0,
        total_paid DECIMAL(10, 2) DEFAULT 0,
        reward_tag VARCHAR(100),
        last_event_name VARCHAR(255),
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      )
    `);

    await pool.query(`
      ALTER TABLE participant_metadata
      ADD COLUMN IF NOT EXISTS reported BOOLEAN NOT NULL DEFAULT FALSE
    `);

    // Create quiz table
    await pool.query(`
      CREATE TABLE IF NOT EXISTS quizzes (
        id VARCHAR(36) PRIMARY KEY,
        title VARCHAR(255) NOT NULL,
        description TEXT,
        required_score_percent INTEGER DEFAULT 100,
        reward_location VARCHAR(255),
        reward_address TEXT,
        meeting_time VARCHAR(255),
        created_at TIMESTAMP DEFAULT NOW()
      )
    `);

    // Create quiz_questions table
    await pool.query(`
      CREATE TABLE IF NOT EXISTS quiz_questions (
        id SERIAL PRIMARY KEY,
        quiz_id VARCHAR(36) REFERENCES quizzes(id) ON DELETE CASCADE,
        question_text TEXT NOT NULL,
        correct_answer VARCHAR(1) NOT NULL,
        explanation TEXT,
        display_order INTEGER,
        created_at TIMESTAMP DEFAULT NOW()
      )
    `);

    // Create quiz_options table for question choices
    await pool.query(`
      CREATE TABLE IF NOT EXISTS quiz_options (
        id SERIAL PRIMARY KEY,
        question_id INTEGER REFERENCES quiz_questions(id) ON DELETE CASCADE,
        option_letter VARCHAR(1) NOT NULL,
        option_text TEXT NOT NULL,
        created_at TIMESTAMP DEFAULT NOW()
      )
    `);

    // Create quiz_submissions table to track user progress
    await pool.query(`
      CREATE TABLE IF NOT EXISTS quiz_submissions (
        id SERIAL PRIMARY KEY,
        quiz_id VARCHAR(36) REFERENCES quizzes(id) ON DELETE CASCADE,
        voter_token VARCHAR(255),
        question_id INTEGER REFERENCES quiz_questions(id),
        selected_answer VARCHAR(1),
        is_correct BOOLEAN,
        submitted_at TIMESTAMP DEFAULT NOW(),
        UNIQUE(quiz_id, voter_token, question_id)
      )
    `);

    console.log('Quiz tables initialized successfully');
    console.log('Dashboard tables initialized successfully');
    console.log('Database tables initialized successfully');
  } catch (error) {
    console.error('Error initializing database:', error);
    throw error;
  }
}

export function getPool() {
  return pool;
}
