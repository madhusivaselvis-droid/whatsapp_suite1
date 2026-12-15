CREATE TABLE IF NOT EXISTS settings (
  `key` VARCHAR(100) PRIMARY KEY,
  value LONGTEXT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- One row per phone number ever seen: WhatsApp check result + consent status.
CREATE TABLE IF NOT EXISTS contacts (
  phone          VARCHAR(20) PRIMARY KEY,
  name           VARCHAR(255),
  wa_status      VARCHAR(20),
  wa_mode        VARCHAR(20),
  wa_checked_at  BIGINT,
  consent        VARCHAR(20),
  consent_source VARCHAR(255),
  consent_at     BIGINT,
  created_at     BIGINT NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Full history of opt-ins and opt-outs (proof of consent).
CREATE TABLE IF NOT EXISTS consent_events (
  id          INT AUTO_INCREMENT PRIMARY KEY,
  phone       VARCHAR(20) NOT NULL,
  action      VARCHAR(20) NOT NULL,
  source      VARCHAR(255),
  campaign_id INT,
  created_at  BIGINT NOT NULL,
  INDEX idx_consent_phone (phone)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Each WhatsApp number check (for hourly/daily limits).
CREATE TABLE IF NOT EXISTS check_log (
  ts   BIGINT NOT NULL,
  mode VARCHAR(20) NOT NULL,
  INDEX idx_check_ts (ts)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS campaigns (
  id               INT AUTO_INCREMENT PRIMARY KEY,
  name             VARCHAR(255) NOT NULL,
  template_name    VARCHAR(512) NOT NULL,
  template_lang    VARCHAR(32) NOT NULL,
  template_json    LONGTEXT NOT NULL,
  mapping_json     LONGTEXT NOT NULL,
  click_url        TEXT,
  send_rate        DOUBLE NOT NULL DEFAULT 5,
  require_verified TINYINT NOT NULL DEFAULT 1,
  require_optin    TINYINT NOT NULL DEFAULT 1,
  status           VARCHAR(20) NOT NULL DEFAULT 'draft',
  info             TEXT,
  last_error       TEXT,
  demo             TINYINT NOT NULL DEFAULT 0,
  created_at       BIGINT NOT NULL,
  started_at       BIGINT,
  finished_at      BIGINT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS recipients (
  id           INT AUTO_INCREMENT PRIMARY KEY,
  campaign_id  INT NOT NULL,
  phone        VARCHAR(20) NOT NULL,
  name         VARCHAR(255),
  vars_json    LONGTEXT NOT NULL,
  wa_status    VARCHAR(20),
  status       VARCHAR(20) NOT NULL DEFAULT 'queued',
  wamid        VARCHAR(191),
  error_code   VARCHAR(64),
  error_text   TEXT,
  sent_at      BIGINT,
  delivered_at BIGINT,
  read_at      BIGINT,
  failed_at    BIGINT,
  track_token  VARCHAR(64),
  clicked_at   BIGINT,
  click_count  INT NOT NULL DEFAULT 0,
  replied_at   BIGINT,
  reply_text   TEXT,
  opted_in_at  BIGINT,
  opted_out_at BIGINT,
  UNIQUE KEY uniq_campaign_phone (campaign_id, phone),
  UNIQUE KEY uniq_rec_wamid (wamid),
  UNIQUE KEY uniq_rec_track_token (track_token),
  INDEX idx_rec_phone (phone),
  INDEX idx_rec_camp_status (campaign_id, status),
  INDEX idx_rec_phone_status (phone, status),
  CONSTRAINT fk_rec_campaign FOREIGN KEY (campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS inbound (
  id            INT AUTO_INCREMENT PRIMARY KEY,
  wamid         VARCHAR(191),
  phone         VARCHAR(20) NOT NULL,
  profile_name  VARCHAR(255),
  type          VARCHAR(50),
  text          LONGTEXT,
  payload       TEXT,
  context_wamid VARCHAR(191),
  campaign_id   INT,
  received_at   BIGINT NOT NULL,
  UNIQUE KEY uniq_inbound_wamid (wamid)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS uploads (
  id            VARCHAR(64) PRIMARY KEY,
  file          VARCHAR(255) NOT NULL,
  mime          VARCHAR(100) NOT NULL,
  size          BIGINT NOT NULL,
  original_name VARCHAR(255),
  meta_media_id VARCHAR(191),
  meta_media_at BIGINT,
  created_at    BIGINT NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS templates (
  id           INT AUTO_INCREMENT PRIMARY KEY,
  name         VARCHAR(512) NOT NULL,
  language     VARCHAR(32) NOT NULL,
  category     VARCHAR(32) NOT NULL,
  kind         VARCHAR(32) NOT NULL,
  status       VARCHAR(32) NOT NULL,
  meta_id      VARCHAR(191),
  def_json     LONGTEXT NOT NULL,
  meta_json    LONGTEXT NOT NULL,
  uploads_json LONGTEXT NOT NULL,
  created_at   BIGINT NOT NULL,
  updated_at   BIGINT,
  UNIQUE KEY uniq_tpl_name_lang (name, language)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS webhook_events (
  id          INT AUTO_INCREMENT PRIMARY KEY,
  event_key   VARCHAR(255) NOT NULL,
  wamid       VARCHAR(191),
  event_type  VARCHAR(32) NOT NULL,
  payload     LONGTEXT NOT NULL,
  processed   TINYINT NOT NULL DEFAULT 0,
  received_at BIGINT NOT NULL,
  UNIQUE KEY uniq_webhook_event_key (event_key),
  INDEX idx_webhook_wamid (wamid),
  INDEX idx_webhook_received (received_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS link_clicks (
  id           INT AUTO_INCREMENT PRIMARY KEY,
  recipient_id INT NOT NULL,
  campaign_id  INT NOT NULL,
  phone        VARCHAR(20) NOT NULL,
  target_url   TEXT NOT NULL,
  user_agent   TEXT,
  ip_address   VARCHAR(64),
  clicked_at   BIGINT NOT NULL,
  INDEX idx_click_recipient (recipient_id),
  INDEX idx_click_campaign (campaign_id),
  CONSTRAINT fk_click_recipient FOREIGN KEY (recipient_id) REFERENCES recipients(id) ON DELETE CASCADE,
  CONSTRAINT fk_click_campaign FOREIGN KEY (campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS users (
  id            INT AUTO_INCREMENT PRIMARY KEY,
  email         VARCHAR(255) NOT NULL,
  name          VARCHAR(255),
  role          VARCHAR(20) NOT NULL DEFAULT 'member',
  status        VARCHAR(20) NOT NULL DEFAULT 'pending',
  google_sub    VARCHAR(255),
  created_at    BIGINT NOT NULL,
  last_login_at BIGINT,
  UNIQUE KEY uniq_users_email (email),
  UNIQUE KEY uniq_users_google_sub (google_sub)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS auth_otps (
  email        VARCHAR(255) PRIMARY KEY,
  code_hash    VARCHAR(128) NOT NULL,
  name         VARCHAR(255),
  mode         VARCHAR(20) NOT NULL DEFAULT 'login',
  expires_at   BIGINT NOT NULL,
  attempts     INT NOT NULL DEFAULT 0,
  last_sent_at BIGINT NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS sessions (
  token_hash VARCHAR(64) PRIMARY KEY,
  user_id    INT NOT NULL,
  expires_at BIGINT NOT NULL,
  created_at BIGINT NOT NULL,
  INDEX idx_sessions_user (user_id),
  INDEX idx_sessions_exp (expires_at),
  CONSTRAINT fk_session_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
