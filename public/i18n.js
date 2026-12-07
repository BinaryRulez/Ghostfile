'use strict';

// Tiny translation table. The page picks French or English from the browser language.
(function () {
  const STRINGS = {
    en: {
      home_title: 'Share files without uploading them',
      home_lead: 'Create a room, send the link, drop files. Downloads go straight from one browser to another: nothing is stored on a server.',
      create_room: 'Create a room',
      home_step1: 'Create a room and copy its link.',
      home_step2: 'Whoever opens the link joins the room, no account needed.',
      home_step3: 'Drop a file: it is listed in the room. Anyone can download it directly from your browser while your tab stays open.',
      you_are: 'You are',
      rename_hint: 'Click to change your name',
      copy_link: 'Copy link',
      link_copied: 'Link copied',
      owner_note: 'You own this room. Share the link with the people you want to invite.',
      guest_note: 'Anyone with this link can join the room.',
      files: 'Files',
      add_files: 'Add files',
      drop_here: 'Drop files here, or anywhere on the page',
      drop_overlay: 'Drop to share in this room',
      files_note: 'Files stay on the computer of the person who shared them. They disappear when that person closes their tab. Only open files from people you trust.',
      no_files: 'No files yet.',
      people: 'People',
      you: 'you',
      owner: 'owner',
      kick: 'Remove',
      close_room: 'Close the room',
      close_room_confirm: 'Close the room for everyone? The link will stop working.',
      download: 'Download',
      remove: 'Remove',
      cancel: 'Cancel',
      shared_by: 'shared by {nick}',
      shared_by_you: 'shared by you',
      online: 'online',
      connecting: 'Connecting…',
      queued: 'Waiting: the sender is busy with other downloads…',
      receiving: 'Receiving {pct}% · {speed}',
      sending: 'Sending to {nick}: {pct}% · {speed}',
      sending_queued: '{nick} is waiting',
      saved: 'Downloaded',
      sent: 'Sent to {nick}',
      failed_direct: 'Direct connection impossible between your two networks (firewall or strict network). Try again from another network, for example a phone hotspot.',
      failed_gone: 'This file is no longer available.',
      failed_interrupted: 'Transfer interrupted.',
      failed_read: 'The sender could not read the file (moved or deleted?).',
      failed_write: 'Could not write the file on your disk.',
      big_file_warning: 'This browser keeps the whole file in memory before saving it. Above 2 GB, use Chrome or Edge.',
      reconnecting: 'Connection to the room lost, reconnecting…',
      sending_warning: 'Files are being sent. Closing this tab will stop them.',
      error_room_not_found: 'This room does not exist',
      error_room_not_found_text: 'The link may be wrong, or the room was deleted after staying empty for 24 hours.',
      error_room_closed: 'This room was closed',
      error_room_closed_text: 'Its owner closed it. Ask them for a new link.',
      error_kicked: 'You were removed from this room',
      error_kicked_text: 'The owner of the room removed you.',
      error_room_full: 'This room is full',
      error_room_full_text: 'A room holds up to 100 people.',
      error_rate_limited: 'Too many rooms created from your connection. Try again in an hour.',
      error_generic: 'Something went wrong. Try again.',
      back_home: 'Back to home',
      unknown: 'someone',
      animals: ['Otter', 'Fox', 'Owl', 'Panda', 'Koala', 'Lynx', 'Beaver', 'Badger', 'Falcon', 'Hedgehog', 'Squirrel', 'Penguin', 'Seal', 'Hare', 'Heron', 'Wolf'],
    },
    fr: {
      home_title: 'Partager des fichiers sans les envoyer sur un serveur',
      home_lead: 'Créez une salle, donnez le lien, déposez des fichiers. Les téléchargements vont directement d’un navigateur à l’autre : rien n’est stocké sur un serveur.',
      create_room: 'Créer une salle',
      home_step1: 'Créez une salle et copiez son lien.',
      home_step2: 'Toute personne qui ouvre le lien entre dans la salle, sans compte.',
      home_step3: 'Déposez un fichier : il apparaît dans la salle. Chacun peut le télécharger directement depuis votre navigateur tant que votre onglet reste ouvert.',
      you_are: 'Vous êtes',
      rename_hint: 'Cliquez pour changer de pseudo',
      copy_link: 'Copier le lien',
      link_copied: 'Lien copié',
      owner_note: 'Vous êtes propriétaire de cette salle. Donnez le lien aux personnes que vous voulez inviter.',
      guest_note: 'Toute personne qui a ce lien peut entrer dans la salle.',
      files: 'Fichiers',
      add_files: 'Ajouter',
      drop_here: 'Glissez des fichiers ici, ou n’importe où sur la page',
      drop_overlay: 'Déposez pour partager dans la salle',
      files_note: 'Les fichiers restent sur l’ordinateur de la personne qui les a déposés et disparaissent quand elle ferme son onglet. N’ouvrez que des fichiers de personnes de confiance.',
      no_files: 'Aucun fichier pour l’instant.',
      people: 'Personnes',
      you: 'vous',
      owner: 'propriétaire',
      kick: 'Exclure',
      close_room: 'Fermer la salle',
      close_room_confirm: 'Fermer la salle pour tout le monde ? Le lien cessera de fonctionner.',
      download: 'Télécharger',
      remove: 'Retirer',
      cancel: 'Annuler',
      shared_by: 'déposé par {nick}',
      shared_by_you: 'déposé par vous',
      online: 'en ligne',
      connecting: 'Connexion…',
      queued: 'En attente : l’émetteur envoie déjà d’autres fichiers…',
      receiving: 'Réception {pct} % · {speed}',
      sending: 'Envoi à {nick} : {pct} % · {speed}',
      sending_queued: '{nick} attend son tour',
      saved: 'Téléchargé',
      sent: 'Envoyé à {nick}',
      failed_direct: 'Connexion directe impossible entre vos deux réseaux (pare-feu ou réseau strict). Réessayez depuis un autre réseau, par exemple un partage de connexion mobile.',
      failed_gone: 'Ce fichier n’est plus disponible.',
      failed_interrupted: 'Transfert interrompu.',
      failed_read: 'L’émetteur n’a pas pu lire le fichier (déplacé ou supprimé ?).',
      failed_write: 'Impossible d’écrire le fichier sur votre disque.',
      big_file_warning: 'Ce navigateur garde le fichier entier en mémoire avant de l’enregistrer. Au-delà de 2 Go, utilisez Chrome ou Edge.',
      reconnecting: 'Connexion à la salle perdue, reconnexion…',
      sending_warning: 'Des fichiers sont en cours d’envoi. Fermer l’onglet les interrompra.',
      error_room_not_found: 'Cette salle n’existe pas',
      error_room_not_found_text: 'Le lien est peut-être erroné, ou la salle a été supprimée après être restée vide 24 h.',
      error_room_closed: 'Cette salle a été fermée',
      error_room_closed_text: 'Son propriétaire l’a fermée. Demandez-lui un nouveau lien.',
      error_kicked: 'Vous avez été exclu de cette salle',
      error_kicked_text: 'Le propriétaire de la salle vous a exclu.',
      error_room_full: 'Cette salle est pleine',
      error_room_full_text: 'Une salle accueille jusqu’à 100 personnes.',
      error_rate_limited: 'Trop de salles créées depuis votre connexion. Réessayez dans une heure.',
      error_generic: 'Une erreur est survenue. Réessayez.',
      back_home: 'Retour à l’accueil',
      unknown: 'quelqu’un',
      animals: ['Loutre', 'Renard', 'Hibou', 'Panda', 'Koala', 'Lynx', 'Castor', 'Blaireau', 'Faucon', 'Hérisson', 'Écureuil', 'Manchot', 'Phoque', 'Lièvre', 'Héron', 'Loup'],
    },
  };

  const lang = (navigator.languages || [navigator.language || 'en'])
    .map((l) => String(l).slice(0, 2).toLowerCase())
    .find((l) => STRINGS[l]) || 'en';
  const table = STRINGS[lang];

  function t(key, vars) {
    let s = table[key] ?? STRINGS.en[key] ?? key;
    if (vars && typeof s === 'string') {
      s = s.replace(/\{(\w+)\}/g, (_, k) => (vars[k] ?? ''));
    }
    return s;
  }

  function apply(root) {
    document.documentElement.lang = lang;
    for (const el of root.querySelectorAll('[data-i18n]')) el.textContent = t(el.dataset.i18n);
    for (const el of root.querySelectorAll('[data-i18n-title]')) el.title = t(el.dataset.i18nTitle);
  }

  window.I18N = { t, apply, lang };
})();
