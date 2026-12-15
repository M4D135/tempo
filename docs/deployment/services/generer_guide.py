from argparse import ArgumentParser
from pathlib import Path

from reportlab.lib.colors import HexColor
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import ParagraphStyle
from reportlab.pdfbase import pdfmetrics as fm
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.pdfgen import canvas
from reportlab.platypus import Paragraph

BASE = Path(__file__).resolve().parent
cli = ArgumentParser(description="Générer le guide de mise en service de Tempo au format PDF.")
cli.add_argument("--polices", type=Path, default=Path("/System/Library/Fonts/Supplemental"))
cli.add_argument("--sortie", type=Path, default=BASE / "Tempo-guide-administration.pdf")
args = cli.parse_args()
out = args.sortie
for a, f in [
    ("A", "Arial"),
    ("B", "Arial Bold"),
    ("M", "Courier New"),
    ("MB", "Courier New Bold"),
    ("T", "Trebuchet MS Bold"),
]:
    fm.registerFont(TTFont(a, str(args.polices / (f + ".ttf"))))
fm.registerFontFamily("A", normal="A", bold="B")
W, H = A4
c = canvas.Canvas(str(out), pagesize=A4, invariant=1)
c.setTitle("Tempo | Déploiement et exploitation par services")
c.setAuthor("Tempo")
c.setSubject("Guide de déploiement pour Kubernetes, Docker Compose et Proxmox VE")
L = 42
R = W - L
D = R - L
ink = "#162443"
body = "#263951"
violet = "#5048BB"
pale = "#F1F1FC"
muted = "#52647B"
line = "#DDE4EE"
green = "#06675F"
mint = "#E8F6F2"
white = "#FFFFFF"
yellow = "#F4A424"
p = 0


def rect(x, y, w, h, col, r=0):
    c.setFillColor(HexColor(col))
    c.roundRect(x, H - y - h, w, h, r, fill=1, stroke=0)


def draw(x, y, s, font="A", size=10, col=body, align="l"):
    c.setFillColor(HexColor(col))
    c.setFont(font, size)
    getattr(c, {"l": "drawString", "r": "drawRightString", "c": "drawCentredString"}[align])(
        x, H - y, s
    )


def path(x, y, x2, y2, col=line, th=0.65):
    c.setStrokeColor(HexColor(col))
    c.setLineWidth(th)
    c.line(x, H - y, x2, H - y2)


def logo(x, y):
    rect(x, y, 24, 24, "#5B54CF", 7)
    rect(x + 5, y + 6, 11, 12, "#ADA9ED", 2)
    rect(x + 7, y + 8, 11, 12, white, 2)
    for dx in [10, 14]:
        rect(x + dx, y + 6, 1.4, 4, violet, 0.7)
    path(x + 10, y + 14, x + 12, y + 16, violet, 1.35)
    path(x + 12, y + 16, x + 15, y + 12.6, violet, 1.35)
    c.setStrokeColor(HexColor(white))
    c.setLineWidth(1)
    c.setFillColor(HexColor(yellow))
    c.circle(x + 19, H - y - 5, 3.3, fill=1)


def par(text, w=D, size=10.6, lead=None, color=body, font="A"):
    st = ParagraphStyle(
        "p",
        fontName=font,
        fontSize=size,
        leading=lead or size * 1.36,
        textColor=HexColor(color),
        splitLongWords=False,
    )
    block = Paragraph(text, st)
    _, h = block.wrap(w - 1.6, 1000)
    for row in block.blPara.lines:
        space = row[0] if isinstance(row, tuple) else row.extraSpace
        if space < -1.65:
            print("débordement", p, round(space, 1), text[:52])
    return block, h


def paint(b, x, y, h):
    b.drawOn(c, x, H - y - h)


def text(s, size=10.6, gap=6, col=body):
    global y
    b, h = par(s, size=size, color=col)
    paint(b, L, y, h)
    y += h + gap


def h2(t):
    global y
    y += 4
    draw(L, y + 12, t, "T", 14.2, ink)
    y += 20


def code(s):
    global y
    rows = s.strip().split("\n")
    fs = 9.4
    longest = max(fm.stringWidth(row, "M", fs) for row in rows)
    if longest > D - 24:
        fs *= (D - 24) / longest
    if fs < 8:
        print("code petit", p, fs)
    h = 16 + len(rows) * 13.2
    rect(L, y, D, h, "#172B46", 5)
    for i, row in enumerate(rows):
        draw(L + 11, y + 17 + i * 13.2, row, "MB", fs, "#F5F9FF")
    y += h + 7


def notice(t, s, ok=False):
    global y
    b, h = par(s, D - 28, 10.15, 14.4)
    rect(L, y, D, 34 + h, mint if ok else pale, 6)
    rect(L, y + 5, 3.2, 24 + h, green if ok else violet, 1.5)
    draw(L + 13, y + 16.7, t, "B", 10.4, green if ok else violet)
    paint(b, L + 13, y + 23, h)
    y += h + 43


def table(cols, rows, s=9.85, pad=6):
    global y
    ws = [D * i for i in cols]
    for index, row in enumerate(rows):
        head = index == 0
        blocks = [
            par(
                t,
                w - 16,
                s - 0.35 if head else s,
                (s - 0.25 if head else s) * 1.32,
                white if head else (ink if j == 0 else body),
                "B" if head or j == 0 else "A",
            )
            for j, (t, w) in enumerate(zip(row, ws))
        ]
        ht = max(h for b, h in blocks) + 2 * pad
        rect(L, y, D, ht, ink if head else ("#F3F6FA" if index % 2 == 1 else white))
        x = L
        for (b, h), w in zip(blocks, ws):
            paint(b, x + 8, y + (ht - h) / 2, h)
            x += w
        y += ht
    path(L, y, R, y)
    y += 9


def point(n, t, s):
    global y
    y += 3
    rect(L, y, 22, 22, pale, 6)
    draw(L + 11, y + 15, str(n), "B", 10.3, violet, "c")
    draw(L + 32, y + 12, t, "B", 11, ink)
    b, h = par(s, D - 32, 10.35)
    paint(b, L + 32, y + 18, h)
    y += h + 26


def start(title, section, lead):
    global p, y
    p += 1
    c.bookmarkPage("p" + str(p))
    c.addOutlineEntry(title, "p" + str(p))
    logo(L, 25)
    draw(L + 32, 43, "Tempo", "T", 18, ink)
    draw(R, 42, "EXPLOITATION     /     " + section, "B", 9, muted, "r")
    path(L, 61, R, 61)
    draw(L, 100, title, "T", 25.5, ink)
    if fm.stringWidth(title, "T", 25.5) > D:
        print("titre long", p)
    y = 112
    text(lead, 11.45, 12, muted)


def end():
    print("page", p, round(y), "marge", round(781 - y))
    path(L, 789, R, 789)
    draw(L, 808, "TEMPO    /    SERVICES     •     DÉCEMBRE 2026", "B", 8.25, muted)
    draw(R - 49, 808, "LINUX AMD64", "B", 8.25, muted, "r")
    draw(R, 809, f"{p:02d} / 10", "B", 9.15, violet, "r")
    c.showPage()


def link(x, t, url):
    draw(x, y + 9, t, "B", 9, violet)
    c.linkURL(
        url, (x, H - y - 11, x + fm.stringWidth(t, "B", 9), H - y + 1), relative=0, thickness=0
    )


def arrow(x1, yy, x2):
    path(x1, yy, x2, yy, violet, 1.2)
    path(x2 - 4, yy - 3, x2, yy, violet, 1.2)
    path(x2 - 4, yy + 3, x2, yy, violet, 1.2)


start(
    "Déployer Tempo par services",
    "01    ARCHITECTURE",
    "Tempo gère les congés et les présences. Pour une instance neuve, la plateforme fournit une URL HTTPS, une base PostgreSQL, un volume persistant et la planification des traitements.",
)
h2("Le trajet d’une requête")
y += 3
for x, w, t, st, a in [
    (L, 102, "Navigateur", "Utilisateur", False),
    (L + 126, 105, "Frontal", "HTTPS 443", False),
    (L + 255, 113, "Tempo web", "HTTP privé 3000", True),
    (L + 392, D - 392, "PostgreSQL", "TCP privé 5432", False),
]:
    rect(x, y, w, 54, violet if a else pale, 6)
    draw(x + w / 2, y + 22, t, "B", 11, white if a else ink, "c")
    draw(x + w / 2, y + 39, st, "A", 9.1, white if a else muted, "c")
for dx in [102, 231, 368]:
    arrow(L + dx + 3, y + 27, L + dx + 21)
path(L + 311, y + 54, L + 311, y + 70, violet, 1.15)
rect(L + 245, y + 70, 133, 35, mint, 5)
draw(L + 311.5, y + 84, "Volume persistant", "B", 9.4, green, "c")
draw(L + 311.5, y + 97, "/app/uploads", "M", 9.5, green, "c")
path(L + 451, y + 54, L + 451, y + 70, violet, 1.15)
rect(L + 392, y + 70, D - 392, 35, pale, 5)
draw(L + 451, y + 84, "Tâches et migration", "B", 9.2, ink, "c")
draw(L + 451, y + 97, "Accès privés", "A", 9.25, muted, "c")
draw(L, y + 81, "Une seule entrée publique", "B", 10, ink)
draw(L, y + 97, "Les traitements accèdent directement à la base.", "A", 9.35, muted)
y += 120
h2("Ce que contient le pack")
table(
    [0.29, 0.71],
    [
        ["Élément", "Usage"],
        [
            "Image Tempo",
            "Une image pour le serveur, la migration, l’assistant initial et les dix traitements métier. Aucun dépôt de sources à cloner.",
        ],
        [
            "Image PostgreSQL",
            "Option pour le parcours Compose si la plateforme ne fournit pas de base. Version 16.15, stockage à prévoir séparément.",
        ],
        [
            "Configuration",
            "Deux parcours au choix. Le générateur prépare les manifestes, les scripts SQL, les commandes des tâches et un exemple de frontal Nginx.",
        ],
        [
            "Outils de contrôle",
            "Empreintes des fichiers, contrôle du démarrage et essai HTTPS. Les commandes à copier figurent dans LISEZ-MOI.md.",
        ],
    ],
    10.1,
    7,
)
notice(
    "Point de départ",
    "Ce parcours crée un site indépendant. Pour reprendre des données ou des comptes issus d’une installation avec identité partagée, préparer et tester une migration sur copie avant la bascule.",
)
h2("Choisir son parcours")
for xx, yy, num, t, pg in [
    (0, 0, "02–03", "Prérequis et accès", 2),
    (265, 0, "04", "Kubernetes", 4),
    (0, 25, "05", "Docker Compose", 5),
    (265, 25, "06–09", "Recette et exploitation", 6),
]:
    draw(L + xx, y + yy + 12, num, "B", 10.1, violet)
    draw(L + xx + 47, y + yy + 12, t, "B", 10.3, ink)
    c.linkRect(
        "",
        f"p{pg}",
        (L + xx, H - y - yy - 16, L + xx + 228, H - y - yy + 1),
        relative=0,
        thickness=0,
    )
y += 62
notice(
    "Référence de la livraison",
    "Application be430f5   •   Linux amd64   •   PostgreSQL 16.15. Sur Proxmox VE, commencer par la page 10 pour choisir le parcours adapté aux services disponibles.",
    True,
)
end()

start(
    "Préparer l’hébergement",
    "02    PRÉREQUIS",
    "Réunir les accès et réserver les ressources avant de charger l’image. Choisir Kubernetes ou Compose pour chaque instance.",
)
table(
    [0.22, 0.47, 0.31],
    [
        ["Responsable", "À fournir", "Contrôle préalable"],
        [
            "Plateforme",
            "Nœud Linux amd64. Kubernetes avec CronJob et fuseau horaire, ou Docker Compose avec profils et secrets.",
            "Le moteur accepte l’image et peut la lire hors du registre public.",
        ],
        [
            "Réseau",
            "Un nom DNS dédié, un certificat HTTPS reconnu et une route à la racine du site, sur le port 443.",
            "Le frontal peut joindre tempo-web sur 3000.",
        ],
        [
            "Base de données",
            "PostgreSQL 16 en UTF-8. Une base vide et deux rôles de connexion par environnement.",
            "Le web et les traitements joignent le service privé.",
        ],
        [
            "Stockage",
            "Volume de fichiers monté sur /app/uploads. Écriture par UID et GID 1001.",
            "Le volume est conservé après remplacement du conteneur.",
        ],
        [
            "Exploitation",
            "Coffre de secrets, collecte des journaux, alertes et sauvegardes. Relais SMTP facultatif.",
            "Un responsable est désigné pour les restaurations.",
        ],
    ],
    9.95,
    6.4,
)
h2("Dimensionnement de départ")
text(
    "Le modèle Kubernetes réserve 100 mCPU et 256 Mio par conteneur Tempo, avec une limite mémoire de 1 Gio. Le volume initial de 10 Gio est en lecture-écriture sur un nœud. Ajuster ces valeurs selon les mesures de charge et le volume des fichiers. Prévoir plusieurs traitements simultanés toutes les cinq minutes."
)
h2("Vérifier la livraison")
text(
    "Sur un poste d’administration, placer l’archive et son fichier de contrôle dans le même dossier. Comparer la somme à celle transmise par un canal fiable, puis lancer les commandes ci-dessous. Python 3.9 ou plus récent suffit pour les outils fournis."
)
code("""sha256sum -c Tempo-services-amd64.tar.gz.sha256
tar -xzf Tempo-services-amd64.tar.gz
cd Tempo-services
sha256sum -c SHA256SUMS""")
notice(
    "Critère de passage",
    "Tous les fichiers sont marqués OK. Comparer ensuite les images à images.json. Arrêter la procédure en cas de différence. Les deux archives d’images sont des exports Docker compressés prêts à importer.",
    True,
)
link(
    L,
    "Volumes persistants Kubernetes",
    "https://kubernetes.io/docs/concepts/storage/persistent-volumes/",
)
y += 15
end()

start(
    "Préparer la base et les accès",
    "03    CONFIGURATION",
    "Choisir la commande de génération page 4 ou 5. Elle crée le dossier site/ en local. Revenir à cette page avant toute migration.",
)
h2("Une base et deux rôles de connexion")
text(
    "Depuis la base de maintenance, le DBA utilise <b>site/base.sql</b> pour créer la base vide <b>tempo_prod</b> et ses deux rôles. Les mots de passe sont gérés séparément."
)
table(
    [0.35, 0.65],
    [
        ["Rôle", "Droits et durée d’utilisation"],
        [
            "tempo_operator_prod",
            "Propriétaire de la base et des objets. Utilisé par la migration. Ne jamais le fournir au serveur web.",
        ],
        [
            "tempo_prod",
            "Accès aux données du site et aux séquences. Le rôle ne crée ni schéma, ni table, ni base. Il ne modifie pas les migrations.",
        ],
    ],
    10,
    6,
)
h2("Ce que le coffre doit fournir")
text(
    "Respecter le nom des Secrets Kubernetes. Sur Compose, injecter les variables via le coffre. Les deux URL visent la même base. Encoder les caractères réservés et tester les connexions TLS.",
    10.25,
)
table(
    [0.30, 0.70],
    [
        ["Secret Kubernetes", "Entrées à provisionner"],
        ["tempo-migration", "<b>TEMPO_OPERATOR_URL</b> pour la connexion directe du propriétaire."],
        [
            "tempo-app",
            "<b>DATABASE_URL</b> pour le rôle applicatif, avec trois clés distinctes nommées <b>SSO_SECRET_KEY</b>, <b>MAIL_ACTION_SECRET</b> et <b>NEXT_SERVER_ACTIONS_ENCRYPTION_KEY</b>. Générer pour chacune 32 octets aléatoires encodés en base64 standard.",
        ],
        [
            "tempo-initialisation",
            "<b>TEMPO_FIRST_RUN_CODE_HASH</b>. Empreinte SHA-256 du code de première installation. Seul le traitement d’amorçage la reçoit.",
        ],
        [
            "tempo-smtp",
            "Facultatif. Fournir SMTP_HOST, SMTP_PORT, SMTP_SECURE, SMTP_USER, SMTP_PASS et MAIL_FROM pour activer les courriels.",
        ],
    ],
    9.7,
    6,
)
h2("Confier le code au premier administrateur")
text(
    "Générer huit symboles aléatoires dans le coffre et transmettre le code par canal privé. L’outil <b>code.py</b> demande deux saisies masquées et restitue l’empreinte. Voir LISEZ-MOI.md.",
    10.3,
)
code("ABCDEFGHJKMNPQRSTUVWXYZ23456789")
notice(
    "À conserver",
    "Conserver les versions des clés dans le coffre. Une nouvelle clé SSO ne déchiffrera pas les anciens réglages. Ne jamais placer de secrets dans les fichiers YAML ou dans les tickets.",
)
end()

start(
    "Déployer sur Kubernetes",
    "04    PARCOURS A",
    "Utiliser un espace de noms réservé à cette instance. Les commandes supposent que le contexte du cluster a été vérifié et que l’équipe dispose des droits sur cet espace.",
)
h2("1   Importer puis préparer les manifestes")
text(
    "Importer images/app.tar.gz dans le registre interne depuis un poste autorisé. Reporter sa référence dans la commande ci-dessous. Préférer un digest du registre ou un tag immuable. Remplacer le domaine et le registre d’exemple. La configuration ne contient aucun secret."
)
code("""REG=registre.exemple.fr/equipe/tempo:be430f5628a2
python3 configurer.py --url https://tempo.exemple.fr --image "$REG"
NS=tempo-prod
K=site/kubernetes
kubectl config current-context""")
text(
    "Préparer la base et les Secrets de la page 3. Contrôler les droits de lecture du registre depuis cet espace et la classe de stockage dans 03-web.yaml. Vérifier que les quotas couvrent les traitements simultanés.",
    10.25,
)
h2("2   Appliquer les fichiers dans l’ordre")
text(
    "Attendre la réussite de chaque étape. Un Job exécute une opération une seule fois. Un échec exige un diagnostic avant reprise. La commande wait peut rester active jusqu’au délai annoncé.",
    10.25,
)
code("""kubectl -n "$NS" apply -f "$K/00-config.yaml"
kubectl -n "$NS" apply -f "$K/01-migration.yaml"
kubectl -n "$NS" wait --for=condition=complete job/tempo-migration --timeout=31m
kubectl -n "$NS" logs job/tempo-migration""")
text(
    "La ligne <b>Tempo | migration | tempo_prod | OK</b> confirme la migration et l’attribution des droits.",
    10.15,
)
code("""kubectl -n "$NS" apply -f "$K/02-initialisation.yaml"
kubectl -n "$NS" wait --for=condition=complete job/tempo-initialisation --timeout=6m
kubectl -n "$NS" logs job/tempo-initialisation
kubectl -n "$NS" apply -f "$K/03-web.yaml"
kubectl -n "$NS" rollout status deployment/tempo-web --timeout=5m""")
h2("3   Vérifier le service interne")
text(
    "Attendre <b>first-run: armed</b> pour une base neuve. Le déploiement doit présenter un pod prêt, un volume attaché et un Service de type ClusterIP nommé tempo-web. Le web démarre avec un seul réplica. Le remplacement de version peut entraîner une courte interruption.",
    10.35,
)
notice(
    "Étape suivante • page 6",
    "Configurer le frontal et terminer l’assistant avant d’appliquer 04-taches.yaml. Le fichier des tâches est réservé à la production. Ne jamais appliquer le répertoire entier en une commande.",
    True,
)
end()

start(
    "Déployer avec Docker Compose",
    "05    PARCOURS B",
    "Charger l’image sur le moteur qui exécutera Tempo. Tous les chemins des commandes partent du dossier extrait.",
)
h2("1   Charger l’image et préparer les fichiers")
code("""docker load -i images/app.tar.gz
python3 configurer.py --url https://tempo.exemple.fr
docker compose -f site/compose.yaml config --quiet""")
text(
    "Le moteur monte site/outils en lecture seule. L’utilisateur 1001 doit pouvoir lire les fichiers. Aucun port de l’hôte n’est publié."
)
h2("2   Choisir la base")
table(
    [0.30, 0.70],
    [
        ["Service retenu", "Opération à effectuer"],
        [
            "PostgreSQL géré",
            "Demander le service au DBA puis suivre la page 3. Le serveur doit être accessible par son nom interne depuis les conteneurs.",
        ],
        [
            "PostgreSQL en conteneur",
            "Charger images/postgres.tar.gz et démarrer le service postgres avec le complément site/postgres.yaml. Suivre la variante décrite dans LISEZ-MOI.md avant de poursuivre.",
        ],
    ],
    10.1,
    7,
)
text(
    "Avec PostgreSQL en conteneur, ajouter <b>-f site/postgres.yaml</b> après <b>-f site/compose.yaml</b> à chaque commande. Contrôler le volume pgdata et le chiffrement des communications.",
    10.15,
)
h2("3   Exécuter les deux opérations ponctuelles")
text(
    "Injecter les variables du coffre décrites page 3. Exécuter chaque commande séparément. Continuer seulement si le code de sortie est zéro et si les journaux confirment les étapes attendues.",
    10.2,
)
code("""docker compose -f site/compose.yaml run --rm --no-deps migration
docker compose -f site/compose.yaml run --rm --no-deps initialisation
unset TEMPO_OPERATOR_URL TEMPO_FIRST_RUN_CODE_HASH""")
h2("4   Démarrer le web seul")
code("""docker compose -f site/compose.yaml up -d --wait tempo-web
docker compose -f site/compose.yaml ps""")
notice(
    "Étape suivante • page 6",
    "Attendre le statut healthy. Raccorder le frontal au réseau privé de tempo-web. Le profil ponctuel regroupe des opérations indépendantes. Ne jamais le démarrer en bloc.",
    True,
)
link(L, "Profils Docker Compose", "https://docs.docker.com/compose/how-tos/profiles/")
y += 15
end()

start(
    "Ouvrir et vérifier le site",
    "06    RECETTE",
    "Limiter d’abord l’accès à l’équipe de recette. Vérifier les règles du frontal avant de transmettre le lien à la personne chargée du premier compte.",
)
h2("Configurer le frontal HTTPS")
text(
    "Utiliser <b>site/nginx.conf</b> comme extrait d’un serveur TLS existant ou transposer ces règles dans la passerelle du site. Conserver le nom d’hôte public, le protocole HTTPS et l’adresse du client établie par le frontal. Remplacer les en-têtes provenant de sources non fiables."
)
table(
    [0.33, 0.67],
    [
        ["Point de contrôle", "Résultat attendu"],
        [
            "Entrée du site",
            "Une origine HTTPS sur 443, sans sous-chemin. La valeur de APP_BASE_URL lui correspond exactement.",
        ],
        [
            "Trafic interne",
            "Le frontal seul atteint tempo-web sur 3000. Filtrer les autres accès avec les règles réseau de la plateforme.",
        ],
        [
            "Chemins réservés",
            "Renvoyer 404 pour tout chemin commençant par /api/internal, /demo ou /__tempo, quelle que soit la méthode HTTP.",
        ],
        [
            "Contenu et journaux",
            "Autoriser les requêtes de 6 Mio. Ne pas mettre les pages privées en cache. Exclure les corps et les données de connexion des journaux.",
        ],
    ],
    9.95,
    6,
)
code("python3 verifier.py https://tempo.exemple.fr")
text(
    "L’outil attend quatre résultats OK. La réponse de <b>/api/health</b> doit annoncer HTTP 200, le statut ok et l’environnement prod. Une réponse 503 signale notamment une perte de connexion à la base. Vérifier également les règles du frontal pour les requêtes POST.",
    10.2,
)
h2("Créer le premier compte")
point(
    1,
    "Ouvrir /premiere-installation",
    "Saisir le code, nommer l’organisation puis créer le compte administrateur et son mot de passe.",
)
point(
    2,
    "Confirmer la fermeture de l’assistant",
    "Se connecter, puis rouvrir le lien initial. Il doit renvoyer vers la connexion. Retirer le secret temporaire et fermer l’accès opérateur courant. Conserver le rôle propriétaire de la base.",
)
point(
    3,
    "Vérifier la persistance",
    "Avec un compte de recette, déposer un avatar et redémarrer le service web. Retrouver le compte et le même fichier. Activer ensuite la planification de la page 7.",
)
notice(
    "Portée du compte",
    "Le premier compte administre son organisation. Il ne dispose pas des privilèges de superadministration de la plateforme. Les environnements séparés se rejoignent par leurs URL respectives.",
    True,
)
end()

start(
    "Planifier les traitements",
    "07    PRODUCTION",
    "Après la création du premier compte, activer un seul ordonnanceur. Les horaires ci-dessous sont exprimés en heure de Paris, y compris lors des changements d’heure.",
)
table(
    [0.315, 0.306, 0.379],
    [
        ["Traitement", "Nom du service", "Déclenchement attendu"],
        ["Rappels de pointage", "attendance-reminders", "Toutes les 5 minutes"],
        ["Courriels en attente", "email-outbox", "Toutes les 5 minutes"],
        ["Expiration des échanges", "shift-swap-expiry", "Toutes les 5 minutes"],
        ["Acquisition des droits", "accrual", "Le 1er du mois à 01 h 30"],
        ["Projection des soldes", "projection", "Le 1er du mois à 02 h 10"],
        ["Programmes de recharge", "recharge", "Chaque jour à 01 h 45"],
        ["Traitement des départs", "offboarding-sweep", "Chaque jour à 03 h 45"],
        ["Clôtures dues", "closeout", "Chaque jour à 04 h 05"],
        ["Purge de conservation", "retention", "Chaque jour à 04 h 30"],
        ["Rappels quotidiens", "reminders", "Chaque jour à 08 h 00"],
    ],
    9.55,
    5.3,
)
h2("Avec Kubernetes")
code("""kubectl -n "$NS" apply -f "$K/04-taches.yaml"
kubectl -n "$NS" get cronjob -l app=tempo-taches""")
text(
    "Attendre dix CronJobs actifs. Le champ timeZone est stable depuis Kubernetes 1.27. Le modèle interdit le chevauchement d’un même CronJob et borne les retards de départ à trois minutes pour les tâches fréquentes ou une heure pour les autres.",
    10.2,
)
h2("Avec Compose")
code("""docker compose -f site/compose.yaml --profile horloge up -d planificateur
docker compose -f site/compose.yaml logs --tail 30 planificateur""")
text(
    "Attendre un service planificateur et dix tâches annoncées. Il lit le calendrier de Tempo et ne rejoue pas automatiquement les créneaux manqués après une interruption. Un ordonnanceur tiers peut utiliser site/taches.tsv à la place du planificateur.",
    10.2,
)
notice(
    "Surveillance",
    "Après cinq à dix minutes, contrôler les trois tâches fréquentes. Exécuter site/recette.sql avec le DBA et suivre la dernière exécution de chaque tâche. Les statuts attendus apparaissent au fil des échéances. Alerter sur les échecs et les passages manquants.",
)
link(
    L,
    "Kubernetes • déclenchement et fuseau des CronJobs",
    "https://kubernetes.io/docs/concepts/workloads/controllers/cron-jobs/",
)
y += 15
end()

start(
    "Sauvegarder et restaurer",
    "08    CONTINUITÉ",
    "La plateforme prend en charge les deux opérations de protection des données. Les dix tâches de Tempo ne sauvegardent ni PostgreSQL, ni les fichiers du volume.",
)
table(
    [0.29, 0.34, 0.37],
    [
        ["Opération", "Calendrier de référence", "Preuve à conserver"],
        [
            "Sauvegarde",
            "Tous les jours à 00 h 30, 06 h 30, 12 h 30 et 18 h 30",
            "Point de reprise daté, complet et lisible.",
        ],
        [
            "Essai de restauration",
            "Dimanche à 04 h 30, heure de Paris",
            "Durée mesurée, contrôles et écarts constatés.",
        ],
    ],
    10,
    7,
)
h2("Constituer un point de reprise cohérent")
text(
    "Conserver la base, le volume /app/uploads, la version des clés du coffre, la configuration et la référence exacte de l’image. Coordonner les instantanés. Si le fournisseur ne garantit pas leur cohérence, suspendre les tâches, attendre leur fin et arrêter les écritures web pendant la capture."
)
text(
    "Chiffrer les sauvegardes, restreindre les accès, fixer la rétention et surveiller les échecs. Prévoir une copie indépendante du stockage principal. Définir avec le métier la perte de données et la durée d’arrêt acceptables.",
    10.25,
)
h2("Rejouer une sauvegarde sur une copie")
point(
    1,
    "Préparer une infrastructure jetable",
    "Préparer un autre serveur avec une base vide de même nom et les deux rôles. Vérifier la cible dans la console du fournisseur. Isoler la copie des utilisateurs, du SMTP et des tâches de production.",
)
point(
    2,
    "Restaurer les composants du même point de reprise",
    "Restaurer la base, le volume cloné et les clés applicatives correspondantes. Garder les adresses de connexion propres à la copie. Le fichier LISEZ-MOI.md contient un exemple pg_dump et pg_restore.",
)
point(
    3,
    "Comparer les résultats",
    "Comparer les sorties de site/recette.sql. Vérifier les droits, les compteurs d’organisations et de comptes, les migrations et les derniers traitements. Lancer le web seul et vérifier connexion, santé et avatars.",
)
point(
    4,
    "Conclure l’exercice",
    "Consigner la durée, la date du point récupéré, les anomalies et les corrections. Retirer la copie selon les règles de conservation du site. Ne pas réarmer l’assistant.",
)
notice(
    "Compatibilité contrôlée",
    "Pour cette livraison, utiliser les outils pg_dump et pg_restore de PostgreSQL 16 avec la cible 16. Un export produit par les outils 17 peut contenir des paramètres inconnus du serveur 16.",
    True,
)
link(
    L,
    "PostgreSQL 16 • référence de pg_restore",
    "https://www.postgresql.org/docs/16/app-pgrestore.html",
)
y += 15
end()

start(
    "Mettre à jour et dépanner",
    "09    EXPLOITATION",
    "Une mise à jour conserve les volumes, les clés, la base et les comptes. La migration du schéma est distincte de l’amorçage du premier compte.",
)
h2("Procéder à une mise à jour")
point(
    1,
    "Préparer une version de repli",
    "Conserver les références des images et la configuration en service. Préparer les nouveaux fichiers dans un autre dossier. Placer le site en maintenance, suspendre les tâches, attendre leur fin et sauvegarder.",
)
point(
    2,
    "Appliquer le schéma et remplacer le web",
    "Recréer uniquement le Job de migration terminé ou exécuter le service migration de Compose. Attendre son succès. Déployer le web avec la nouvelle image et le volume conservé. Ne pas lancer initialisation.",
)
point(
    3,
    "Valider avant réouverture",
    "Reprendre les contrôles de la page 6. Réactiver les tâches et vérifier les passages manqués. Si le schéma ne permet plus d’utiliser l’ancienne image, restaurer le point de reprise complet avant de rouvrir.",
)
h2("Identifier la cause d’un incident")
table(
    [0.29, 0.71],
    [
        ["Symptôme", "Premier contrôle à effectuer"],
        [
            "Image indisponible",
            "Vérifier le registre, les droits de lecture, la référence et la présence d’un nœud Linux amd64.",
        ],
        [
            "Migration en échec",
            "Confirmer le propriétaire, le nom de base et le schéma public. Lire le code Prisma et les migrations inachevées avec le DBA. Ne jamais réinitialiser la base.",
        ],
        [
            "Volume inaccessible",
            "Vérifier le montage de /app/uploads, les droits 1001 et le rattachement au bon nœud. Ne pas supprimer le volume.",
        ],
        [
            "HTTP 502 ou 503",
            "Tester le service privé et sa sonde. Pour 502, vérifier la cible du frontal. Pour 503, contrôler la disponibilité du pod et la connexion PostgreSQL.",
        ],
        [
            "Assistant indisponible",
            "Vérifier l’état du traitement initial. Une redirection vers la connexion après création du compte est normale.",
        ],
        [
            "Aucun courriel",
            "Vérifier le relais SMTP, la présence de ses variables et le dernier passage de email-outbox. Les messages ignorés faute de configuration ne repartent pas seuls.",
        ],
    ],
    9.8,
    5.6,
)
notice(
    "Informations à joindre au ticket",
    "Indiquer l’heure avec fuseau, l’environnement, l’image, le nom du service, le statut HTTP ou le code d’erreur et le dernier changement. Exclure les URL de connexion, les codes, les cookies, les clés et les données personnelles.",
)
end()
start(
    "Héberger Tempo sur Proxmox VE",
    "10    PROXMOX VE",
    "L’équipe infrastructure conserve la gestion de Proxmox et du système Linux. Elle peut héberger les services de Tempo sur une VM Linux mutualisée déjà équipée de Docker Compose.",
)
h2("Choisir le point de déploiement")
table(
    [0.32, 0.68],
    [
        ["Offre de la plateforme", "Parcours à suivre"],
        [
            "VM Linux amd64 avec Docker Compose",
            "Déployer dans le système invité. Réserver un projet Compose, un répertoire stable et des volumes dédiés. Continuer pages 2, 3 et 5.",
        ],
        [
            "Cluster Kubernetes sur Proxmox",
            "Demander un espace dédié et les services de la page 2. Continuer pages 3 et 4. Utiliser uniquement ce parcours pour l’instance.",
        ],
        [
            "Conteneurs LXC seuls",
            "Faire confirmer le moteur et le mode de stockage par l’administrateur. L’import d’une image OCI en LXC ne déploie ni le projet Compose ni ses dépendances. Une adaptation et une recette spécifiques sont nécessaires.",
        ],
    ],
    10,
    6,
)
h2("Préparer la VM Linux côté infrastructure")
point(
    1,
    "Vérifier le moteur dans le système invité",
    "Exécuter les contrôles ci-dessous dans la VM gérée par l’équipe. Garder l’hyperviseur dédié à la virtualisation. Vérifier la capacité du disque qui porte les volumes Docker.",
)
code("""uname -m
docker version
docker compose version
df -h""")
point(
    2,
    "Raccorder le frontal",
    "Placer le frontal sur un réseau privé qui résout tempo-web et le joint sur 3000. Si le frontal est externe, faire fournir une route privée stable. Seul HTTPS sur 443 est destiné aux utilisateurs.",
)
point(
    3,
    "Protéger les données",
    "Lister les disques sauvegardés avec la VM. Recenser séparément les volumes externes et la base gérée. Conserver un point de reprise cohérent selon la page 8.",
)
point(
    4,
    "Vérifier la reprise avant ouverture",
    "Sur la recette, redémarrer le système invité avec l’accord de l’équipe. Vérifier la santé, la connexion, la présence d’un fichier et la reprise d’un seul planificateur. Contrôler aussi les adresses du frontal.",
)
notice(
    "Portée de la validation",
    "Le banc de recette utilise Debian 13 amd64 sous QEMU et Docker Compose. Les règles réseau, le stockage, les sauvegardes et la haute disponibilité du site Proxmox restent à valider sur place.",
    True,
)
link(
    L,
    "Proxmox VE • conteneurs et images OCI",
    "https://pve.proxmox.com/pve-docs/chapter-pct.html#_open_container_initiative_oci_images",
)
y += 15
end()
c.save()
