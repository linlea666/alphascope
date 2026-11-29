"""A browser extension reports what it is doing (its X account, idle / posting / paused, the last error) so the
publish center can tell a running publisher from one whose computer went to sleep."""
from alembic import op

revision = "0018"
down_revision = "0017"
branch_labels = depends_on = None


def upgrade():
    op.execute("ALTER TABLE api_token ADD COLUMN client_state jsonb, ADD COLUMN heartbeat_at timestamptz")


def downgrade():
    op.execute("ALTER TABLE api_token DROP COLUMN client_state, DROP COLUMN heartbeat_at")
