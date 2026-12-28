-- Migration 013: Daily token budget for the R6 voice reply LLM (Groq chat).
-- One row per (store, date). Reset happens naturally: a new date = a new row.

CREATE TABLE IF NOT EXISTS voice_llm_usage (
  store_id BIGINT NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  date DATE NOT NULL,
  tokens_in INTEGER NOT NULL DEFAULT 0,
  tokens_out INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (store_id, date)
);
