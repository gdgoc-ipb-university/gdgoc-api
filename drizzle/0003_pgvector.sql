-- pgvector for Gogo's memory search by meaning (gogo_fact_vectors). drizzle-kit doesn't emit extensions, so this
-- migration runs before the table that needs it. The server image is pgvector/pgvector:pg17 (README).
CREATE EXTENSION IF NOT EXISTS vector;
