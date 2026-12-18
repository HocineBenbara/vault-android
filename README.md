# Vault pour Android

La même application que l'extension Chrome Vault, en web app à installer sur un téléphone Android.
Mêmes profils, mêmes dossiers, mêmes fichiers `.json`, même mot de passe maître.

## Fichiers

- `index.html` : l'écran et les styles
- `app.js` : toute la logique
- `manifest.webmanifest` : nom, icône et couleurs de l'app installée
- `sw.js` : permet d'ouvrir l'app sans réseau
- `icons/` : les icônes

## Mettre l'app en ligne avec GitHub Pages

Une web app doit être servie en HTTPS pour s'installer. GitHub Pages le fait gratuitement.

1. Sur GitHub, crée un dépôt (par exemple `vault-android`) et dépose-y tous ces fichiers, avec le dossier `icons`.
2. Va dans **Settings → Pages**.
3. Sous **Branch**, choisis `main` et le dossier `/ (root)`, puis clique sur **Save**.
4. Après une minute environ, l'adresse s'affiche, par exemple `https://ton-nom.github.io/vault-android/`.

Le code est public si le dépôt est public, mais tes liens et tes mots de passe ne sont jamais sur GitHub : ils restent sur ton téléphone.

## Installer sur le téléphone

1. Ouvre l'adresse dans **Chrome** sur Android.
2. Menu **⋮ → Installer l'application** (ou **Ajouter à l'écran d'accueil**). Le menu ⋮ de Vault propose aussi **Install the app**.
3. L'icône Vault apparaît sur l'écran d'accueil.

## Passer tes profils du PC au téléphone

1. Dans l'extension sur le PC : choisis un profil, puis **Export**. Tu obtiens un fichier `.json`.
2. Envoie ce fichier sur le téléphone (Google Drive, courriel, câble USB…).
3. Dans Vault sur le téléphone : menu **⋮ → Import a .json file…**, puis **New profile**.
4. Les identifiants s'ouvrent avec le même mot de passe maître que sur le PC.

Fais-le pour chaque profil.

## Du téléphone vers le PC

1. Menu **⋮ → Export this profile** (enregistré dans Téléchargements) ou **Share this profile's file…** (pour l'envoyer vers Drive, etc.).
2. Sur le PC, dans l'extension : choisis le même profil, **Import…**, puis **Replace** (ou **Merge**).

Le petit point sur le menu ⋮ et la mention « changes not exported » indiquent qu'un profil a changé depuis son dernier export.

## À savoir

- Les données sont gardées dans Chrome sur le téléphone. Si tu effaces les données de Chrome ou désinstalles l'app, elles sont perdues : exporte régulièrement.
- Sur Android, **Credentials** affiche l'identifiant et le mot de passe avec des boutons **Copy** (à la place de ⚡ Fill).
- Le bouton retour d'Android ferme les fenêtres, le menu et le panneau des dossiers.
- Pour changer l'ordre des dossiers : ouvre le panneau ☰, touche la poignée ⠿ à gauche d'un dossier et fais-la glisser vers le haut ou le bas. « All links » reste toujours en premier. L'ordre est enregistré dans le fichier exporté, comme sur le PC.
- Ce qui n'existe que dans l'extension : le bouton ⚡ Fill, la proposition d'enregistrer une nouvelle connexion sur un site et le lien direct vers un fichier sur le disque.

## Mettre à jour l'app

Remplace les fichiers sur GitHub, puis change `VERSION` dans `sw.js` (par exemple `vault-v2`). Le téléphone prend la nouvelle version à la prochaine ouverture (parfois la deuxième).
