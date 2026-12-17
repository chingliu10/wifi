BEGIN;

CREATE TABLE IF NOT EXISTS cashier_settlement_accounts (
  organization_id BIGINT NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  cashier_user_id BIGINT NOT NULL REFERENCES platform_users(id) ON DELETE RESTRICT,
  started_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  commission_bps INTEGER NOT NULL CHECK (commission_bps BETWEEN 0 AND 10000),
  opening_cash_tzs BIGINT NOT NULL CHECK (opening_cash_tzs BETWEEN 0 AND 1000000000000),
  opening_commission_tzs BIGINT NOT NULL CHECK (opening_commission_tzs BETWEEN 0 AND 1000000000000),
  notes TEXT NOT NULL CHECK (length(notes) BETWEEN 1 AND 500),
  created_by_user_id BIGINT NOT NULL REFERENCES platform_users(id) ON DELETE RESTRICT,
  PRIMARY KEY (organization_id, cashier_user_id)
);

CREATE TABLE IF NOT EXISTS cashier_settlement_entries (
  id BIGSERIAL PRIMARY KEY,
  organization_id BIGINT NOT NULL,
  cashier_user_id BIGINT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('handover','commission_payment','offset')),
  amount_tzs BIGINT NOT NULL CHECK (amount_tzs BETWEEN 1 AND 1000000000000),
  occurred_on DATE NOT NULL DEFAULT ((NOW() AT TIME ZONE 'Africa/Dar_es_Salaam')::date),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_by_user_id BIGINT NOT NULL REFERENCES platform_users(id) ON DELETE RESTRICT,
  request_key UUID NOT NULL,
  notes TEXT NOT NULL CHECK (length(notes) BETWEEN 1 AND 500),
  reverses_id BIGINT UNIQUE,
  FOREIGN KEY (organization_id,cashier_user_id)
    REFERENCES cashier_settlement_accounts(organization_id,cashier_user_id) ON DELETE RESTRICT,
  UNIQUE (organization_id,cashier_user_id,id),
  UNIQUE (organization_id,cashier_user_id,request_key),
  FOREIGN KEY (organization_id,cashier_user_id,reverses_id)
    REFERENCES cashier_settlement_entries(organization_id,cashier_user_id,id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS idx_cashier_settlement_entries_history
  ON cashier_settlement_entries(organization_id,cashier_user_id,id DESC);

CREATE OR REPLACE FUNCTION enforce_cashier_settlement_scope() RETURNS TRIGGER AS $$
DECLARE original cashier_settlement_entries%ROWTYPE;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM platform_users WHERE id=NEW.cashier_user_id
      AND organization_id=NEW.organization_id AND role='cashier') THEN
    RAISE EXCEPTION 'Invalid cashier scope';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM platform_users WHERE id=NEW.created_by_user_id AND active
      AND (role='super_admin' OR (role='client_owner' AND organization_id=NEW.organization_id))) THEN
    RAISE EXCEPTION 'Invalid settlement actor';
  END IF;
  IF TG_TABLE_NAME = 'cashier_settlement_entries' THEN
    IF NEW.occurred_on < (SELECT (started_at AT TIME ZONE 'Africa/Dar_es_Salaam')::date
         FROM cashier_settlement_accounts WHERE organization_id=NEW.organization_id AND cashier_user_id=NEW.cashier_user_id)
       OR NEW.occurred_on > (NOW() AT TIME ZONE 'Africa/Dar_es_Salaam')::date THEN
      RAISE EXCEPTION 'Settlement date outside tracking period';
    END IF;
    IF NEW.reverses_id IS NOT NULL THEN
      SELECT * INTO original FROM cashier_settlement_entries
      WHERE id=NEW.reverses_id AND organization_id=NEW.organization_id AND cashier_user_id=NEW.cashier_user_id;
      IF NOT FOUND OR original.reverses_id IS NOT NULL OR original.kind<>NEW.kind
          OR original.amount_tzs<>NEW.amount_tzs OR original.occurred_on<>NEW.occurred_on THEN
        RAISE EXCEPTION 'Invalid settlement reversal';
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION reject_cashier_settlement_mutation() RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'Settlement records are append-only; use a reversal';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_cashier_settlement_account_scope ON cashier_settlement_accounts;
CREATE TRIGGER trg_cashier_settlement_account_scope BEFORE INSERT ON cashier_settlement_accounts
  FOR EACH ROW EXECUTE FUNCTION enforce_cashier_settlement_scope();
DROP TRIGGER IF EXISTS trg_cashier_settlement_entry_scope ON cashier_settlement_entries;
CREATE TRIGGER trg_cashier_settlement_entry_scope BEFORE INSERT ON cashier_settlement_entries
  FOR EACH ROW EXECUTE FUNCTION enforce_cashier_settlement_scope();
DROP TRIGGER IF EXISTS trg_cashier_settlement_account_immutable ON cashier_settlement_accounts;
CREATE TRIGGER trg_cashier_settlement_account_immutable BEFORE UPDATE OR DELETE ON cashier_settlement_accounts
  FOR EACH ROW EXECUTE FUNCTION reject_cashier_settlement_mutation();
DROP TRIGGER IF EXISTS trg_cashier_settlement_entry_immutable ON cashier_settlement_entries;
CREATE TRIGGER trg_cashier_settlement_entry_immutable BEFORE UPDATE OR DELETE ON cashier_settlement_entries
  FOR EACH ROW EXECUTE FUNCTION reject_cashier_settlement_mutation();

-- Cash is collected at issuance; a voided sale contributes neither cash nor commission.
CREATE OR REPLACE VIEW cashier_settlement_sales AS
SELECT vs.organization_id, vs.cashier_user_id, vs.site_id, vs.id AS sale_id,
       vs.issued_at, vs.sale_price_tzs,
       round(vs.sale_price_tzs::numeric * a.commission_bps / 10000)::bigint AS commission_tzs
FROM voucher_sales vs
JOIN cashier_settlement_accounts a USING (organization_id,cashier_user_id)
WHERE vs.issued_at >= a.started_at AND vs.sale_status='issued';

-- Report-only view. No handover, commission payment or opening balance is new income/expense.
CREATE OR REPLACE VIEW cashier_settlement_report_expenses AS
SELECT organization_id,site_id,category,amount_tzs,expense_date,status FROM accounting_expenses
UNION ALL
SELECT organization_id,site_id,'voucher_commission',commission_tzs,
       (issued_at AT TIME ZONE 'Africa/Dar_es_Salaam')::date,'active'
FROM cashier_settlement_sales WHERE commission_tzs>0;

COMMIT;
