# Peluche Tuteur IA (`tuteur-ia`)

Backend temps réel léger, simulateur web **360×360 px** (carte cible **Waveshare ESP32-S3-Touch-LCD-1.85** avec client léger type **Xiaozhi-ESP32**) et infrastructure Docker Compose + Caddy.

## Architecture & Principes

- **Latence vocale prioritaire** : 1 seul agent rapide (**Gemini 2.5 Flash** avec `thinkingBudget: 0` et sortie JSON structurée), réponse diffusée immédiatement (`tutor_reply`) **avant** les écritures SQLite asynchrones (`score_maitrise`, `memory`, `usage_logs`).
- **Client ESP32-S3 « bête »** : aucune clé API ni logique métier sur le microcontrôleur ; authentification par `DEVICE_TOKEN` sur `/ws` (`Authorization: Bearer <token>` ou `?token=`).
- **Mémoire & Graphe ultra-rapides (< 5 ms)** : SQLite en mode **WAL** avec requête **CTE récursive** chargeant uniquement le nœud actif, ses ancêtres `prerequis_de` (profondeur max 2) et ses enfants directs.
- **Confidentialité & Maîtrise des coûts** : aucun audio brut écrit sur disque (traitement binaire Opus uniquement en RAM), plafond strict `DAILY_MAX_REQUESTS`, WSS + `basic_auth` gérés par Caddy en production.

---

## 1. Démarrage et test en local

```bash
cd tuteur-ia
cp .env.example .env
```

Éditez `.env` avec au minimum :
- `DEVICE_TOKEN` (ex. `dev-local-token` en local)
- `GEMINI_API_KEY` (si non renseignée, le serveur bascule automatiquement sur le provider `mock` local pour tester le simulateur et le graphe hors-ligne)
- `DAILY_MAX_REQUESTS=150`

Installez les dépendances, exécutez les tests unitaires et démarrez :

```bash
npm install
npm test
npm run dev
```

Ouvrez ensuite **http://localhost:3000** :
1. Saisissez votre `DEVICE_TOKEN` et cliquez sur **Connecter**.
2. Cliquez sur **Charger un exemple** puis **Découper en graphe** pour créer votre premier graphe de cours.
3. Testez les modes **Quiz**, **Feynman** et **Socratique** au clavier ou au micro, le minuteur **Pomodoro 25 min**, la **Respiration 60s** et le **tap tactile** sur l'écran rond 360×360.

---

## 2. Connexion ESP32-S3 (Xiaozhi-ESP32)

- **URL WebSocket production** : `wss://tuteur.votre-domaine.fr/ws`
- **En-tête d'authentification** : `Authorization: Bearer <DEVICE_TOKEN>`
- **Heartbeat** : le serveur envoie un `Ping` toutes les **20 secondes** et ferme proprement les connexions mortes après coupure Wi-Fi.
- **Frames binaires Opus** : toute frame WebSocket binaire (`isBinary = true`) est acheminée vers le hook `provider.handleOpusFrame()` en mémoire vive uniquement (prêt pour le pont Opus ↔ Gemini Live API).
- **Messages JSON supportés** :
  - `{"type":"user_message","text":"...","mode":"quiz|feynman|socratique","nodeId":null}`
  - `{"type":"tap","x":180,"y":180}`
  - `{"type":"set_state","emotion":"idle|happy|thinking|listening|surprised"}`
  - `{"type":"pomodoro","action":"start|pause|reset"}`
  - `{"type":"breathing","action":"start|stop"}`

---

## 3. Déploiement en 1 commande sur un VPS Hostinger

### Prérequis sur le VPS (Ubuntu / Debian)
1. Créez un enregistrement DNS `A` pointant `tuteur.votre-domaine.fr` vers l'IP publique de votre VPS Hostinger.
2. Ouvrez les ports `80/tcp`, `443/tcp` et `443/udp` dans le pare-feu (`ufw allow 80,443/tcp && ufw allow 443/udp`).
3. Installez Docker et le plugin Docker Compose (`docker compose version`).

### Déploiement

```bash
# 1. Copiez le projet sur le VPS puis entrez dans le dossier
cd tuteur-ia
cp .env.example .env

# 2. Générez un DEVICE_TOKEN robuste
openssl rand -hex 32

# 3. Générez le hash bcrypt pour la protection basic_auth du dashboard Caddy
docker run --rm caddy:2-alpine caddy hash-password --plaintext 'VOTRE_MOT_DE_PASSE_ADMIN'

# 4. Renseignez .env (DOMAIN, DEVICE_TOKEN, GEMINI_API_KEY, ADMIN_USER, ADMIN_PASSWORD_HASH)
nano .env

# 5. Démarrez toute la stack (Node.js interne :3000 + Caddy SSL automatique 80/443)
docker compose up -d --build
```

### Vérification & Logs

```bash
docker compose ps
docker compose logs -f app
docker compose logs -f caddy
```

- Dashboard sécurisé (`basic_auth`) : `https://tuteur.votre-domaine.fr/`
- Endpoint matériel ESP32 (`WSS` + Bearer token) : `wss://tuteur.votre-domaine.fr/ws`
- Healthcheck : `https://tuteur.votre-domaine.fr/health`
