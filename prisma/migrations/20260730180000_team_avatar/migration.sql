-- Avatar d’équipe additif : les images restent dans le stockage privé et la
-- base ne conserve qu’un chemin relatif ou un grapheme emoji.
CREATE TYPE "AvatarKind" AS ENUM ('EMOJI', 'IMAGE');

ALTER TABLE "Team"
  ADD COLUMN "avatarKind" "AvatarKind" NOT NULL DEFAULT 'EMOJI',
  ADD COLUMN "avatarValue" TEXT,
  ADD COLUMN "avatarZoom" DOUBLE PRECISION NOT NULL DEFAULT 1,
  ADD COLUMN "avatarOffsetX" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "avatarOffsetY" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "Team"
  ADD CONSTRAINT "Team_avatar_zoom_check"
    CHECK ("avatarZoom" BETWEEN 0.7 AND 2.5),
  ADD CONSTRAINT "Team_avatar_offset_x_check"
    CHECK ("avatarOffsetX" BETWEEN -100 AND 100),
  ADD CONSTRAINT "Team_avatar_offset_y_check"
    CHECK ("avatarOffsetY" BETWEEN -100 AND 100);

-- Attribution pseudo-aléatoire mais déterministe. Les 48 premières équipes
-- d’un tenant reçoivent toutes un emoji différent ; au-delà, le catalogue
-- boucle sans rendre la migration fragile.
WITH emoji_catalog AS (
  SELECT emoji, ordinal
  FROM unnest(ARRAY[
    '🌟', '🚀', '🧭', '🛠️', '🎯', '🧩', '⚡', '🌈',
    '🦊', '🐼', '🦉', '🐙', '🐢', '🦋', '🐬', '🦦',
    '🎮', '🕹️', '👾', '🎲', '♟️', '🏆', '💎', '🗺️',
    '🔮', '🪄', '✨', '🌙', '🪐', '☄️', '🤖', '🛸',
    '🎨', '🎸', '🎧', '🎬', '📚', '📸', '🎭', '🪩',
    '☕', '🍕', '🥐', '🍉', '🌮', '🍩', '🥑', '🥂'
  ]::TEXT[]) WITH ORDINALITY AS catalog(emoji, ordinal)
),
ranked_teams AS (
  SELECT
    team.id,
    ROW_NUMBER() OVER (
      PARTITION BY team."organizationId"
      ORDER BY MD5(team.id)
    ) AS position
  FROM "Team" team
  WHERE team."avatarValue" IS NULL
),
selected_avatars AS (
  SELECT ranked.id, catalog.emoji
  FROM ranked_teams ranked
  CROSS JOIN (SELECT COUNT(*)::BIGINT AS total FROM emoji_catalog) size
  JOIN emoji_catalog catalog
    ON catalog.ordinal = ((ranked.position - 1) % size.total) + 1
)
UPDATE "Team" team
SET
  "avatarKind" = 'EMOJI',
  "avatarValue" = selected.emoji
FROM selected_avatars selected
WHERE team.id = selected.id;
