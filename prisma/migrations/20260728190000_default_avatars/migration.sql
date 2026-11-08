-- Préserve tous les choix existants et donne une identité visuelle diversifiée
-- aux comptes historiques restés sur les initiales.
UPDATE "User"
SET
  "avatarEmoji" = COALESCE(
    "avatarEmoji",
    (ARRAY[
      '😀','😎','🦊','🐼','🐸','🦁','🐯','🐨',
      '🦄','🐲','🦉','🐺','🐙','🦋','🌞','🌈',
      '⚡','🔥','🚀','🎯','🎸','🏆','🌊','🌙'
    ]::TEXT[])[1 + (get_byte(decode(md5(id), 'hex'), 0) % 24)]
  ),
  "avatarColor" = COALESCE(
    "avatarColor",
    (ARRAY[
      '#5457D6','#0EA5A0','#E05C6E','#D68A2E',
      '#2F7FD0','#7C5CE0','#3E9B5F','#FF6B5E',
      '#C026D3','#DB2777','#EA580C','#CA8A04',
      '#65A30D','#059669','#0891B2','#2563EB',
      '#4F46E5','#9333EA','#BE123C','#0F766E',
      '#B45309','#15803D','#0369A1','#6D28D9'
    ]::TEXT[])[1 + (get_byte(decode(md5(id), 'hex'), 1) % 24)]
  )
WHERE "avatarEmoji" IS NULL OR "avatarColor" IS NULL;
