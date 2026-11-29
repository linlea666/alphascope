"""English X accounts also post in the new "Clean alert" voice (nr/styles.py CLEAN): two flat lines, size and leverage,
then the liquidation price. Turned on for them like the other styles were in 0016; a person can untick it."""
from alembic import op

revision = "0019"
down_revision = "0018"
branch_labels = depends_on = None


def upgrade():
    op.execute("""UPDATE editorial_account SET enabled_styles = array_append(enabled_styles, 'clean_alert')
                  WHERE platform = 'x' AND language = 'en' AND NOT 'clean_alert' = ANY(enabled_styles)""")


def downgrade():
    op.execute("UPDATE editorial_account SET enabled_styles = array_remove(enabled_styles, 'clean_alert')")
