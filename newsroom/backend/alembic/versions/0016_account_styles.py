"""Accounts turn on the house styles they post in; only those produce posts for them (nr/styles.py FITS). Existing
accounts get every style they could already be written in, so nothing changes until a person unticks one."""
from alembic import op

revision = "0016"
down_revision = "0015"
branch_labels = depends_on = None


def upgrade():
    op.execute("""
    ALTER TABLE editorial_account ADD COLUMN enabled_styles text[] NOT NULL DEFAULT '{}';
    UPDATE editorial_account SET enabled_styles =
        CASE WHEN platform IN ('okx_square', 'binance_square')
             THEN ARRAY['square_story', 'square_board', 'square_fall', 'square_star']
             ELSE ARRAY['whale_alert', 'degen', 'dossier', 'portfolio', 'crowd', 'outcome', 'one_liner'] END;
    """)


def downgrade():
    op.execute("ALTER TABLE editorial_account DROP COLUMN enabled_styles")
