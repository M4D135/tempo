-- Le cadrage reste attaché au profil afin de conserver les GIF/WebP animés :
-- aucune conversion destructive du fichier n'est nécessaire.
ALTER TABLE "User"
  ADD COLUMN "avatarZoom" DOUBLE PRECISION NOT NULL DEFAULT 1,
  ADD COLUMN "avatarOffsetX" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "avatarOffsetY" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "User"
  ADD CONSTRAINT "User_avatar_zoom_check"
    CHECK ("avatarZoom" BETWEEN 0.7 AND 2.5),
  ADD CONSTRAINT "User_avatar_offset_x_check"
    CHECK ("avatarOffsetX" BETWEEN -100 AND 100),
  ADD CONSTRAINT "User_avatar_offset_y_check"
    CHECK ("avatarOffsetY" BETWEEN -100 AND 100);
