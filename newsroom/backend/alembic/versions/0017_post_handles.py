"""An account can post from more X accounts than its own handle (an English desk run from @PerpSleuth, say): a post on
any of them is accepted when its result is recorded."""
from alembic import op

revision = "0017"
down_revision = "0016"
branch_labels = depends_on = None


def upgrade():
    op.execute("ALTER TABLE editorial_account ADD COLUMN post_handles text[] NOT NULL DEFAULT '{}'")


def downgrade():
    op.execute("ALTER TABLE editorial_account DROP COLUMN post_handles")
