"""What a publishing robot did with each post, step by step (the extension's log, docs/15 §3.8): kept so a failure on
X can be read on the server instead of pieced together from screenshots."""
from alembic import op

revision = "0020"
down_revision = "0019"
branch_labels = depends_on = None


def upgrade():
    op.execute("""
    CREATE TABLE publish_trace (
        id bigserial PRIMARY KEY,
        article_id bigint NOT NULL REFERENCES article(id) ON DELETE CASCADE,
        api_token_id bigint REFERENCES api_token(id) ON DELETE SET NULL,
        outcome varchar(40) NOT NULL,
        client varchar(40), version varchar(20), ui varchar(20),
        started_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(),
        meta jsonb NOT NULL DEFAULT '{}', steps jsonb NOT NULL DEFAULT '[]'
    );
    CREATE INDEX publish_trace_article ON publish_trace (article_id, created_at DESC);
    CREATE INDEX publish_trace_created ON publish_trace (created_at DESC);
    """)


def downgrade():
    op.execute("DROP TABLE publish_trace")
