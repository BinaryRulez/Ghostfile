<?php
// Copy this file to config.php to change Ghostfile's settings. Every line is optional.
return [
    // STUN servers given to browsers. Add a TURN relay here if you ever want one:
    // ['urls' => 'turn:turn.example.com:3478', 'username' => 'u', 'credential' => 'p'],
    'ice_servers' => [['urls' => ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478']]],
    'rooms_per_hour_per_ip' => 10,
    'peers_per_room' => 100,
    // Seconds without news from a browser before it counts as gone.
    'peer_timeout' => 120,
];
