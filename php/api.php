<?php
/*
 * Ghostfile signaling backend for plain PHP shared hosting (no Node, no WebSocket).
 *
 * Browsers poll this script: each "sync" request sends the messages the browser
 * has queued and returns the messages waiting for it. The message types are the
 * same as the Node WebSocket server's. File contents never go through here:
 * only room state and the WebRTC handshake.
 *
 * State lives in ./data, one file per room. Shared hosting often stores files
 * on network storage where flock() does nothing, so a room is locked with an
 * atomic mkdir() and saved by writing a temporary file then renaming it over
 * the old one: readers never see a half-written room. Files are named *.php
 * and start with an exit() line, so they cannot be downloaded even if the web
 * server ignores .htaccess.
 *
 * Works with PHP 7.4 and later. Optional settings go in config.php (see
 * config.example.php).
 */

declare(strict_types=1);

$GF = [
    'ice_servers' => [['urls' => ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478']]],
    'rooms_per_hour_per_ip' => 10,
    'alias_lookups_per_minute' => 60,
    'peers_per_room' => 100,
    'files_per_peer' => 500,
    'peer_timeout' => 120,          // seconds without polling before someone counts as gone
    'empty_room_ttl' => 86400,      // rooms with nobody inside for 24 h are deleted
    'closed_room_ttl' => 7 * 86400, // "this room was closed" is remembered for 7 days
    'kick_ban' => 86400,
    'max_batch' => 200,             // messages per sync request
    'max_queue' => 2000,            // waiting messages per person
    'max_body' => 512 * 1024,
    'data_dir' => __DIR__ . '/data',
];
if (is_file(__DIR__ . '/config.php')) {
    $overrides = include __DIR__ . '/config.php';
    if (is_array($overrides)) $GF = array_merge($GF, $overrides);
}

const GF_GUARD = "<?php http_response_code(404); exit; ?>\n";
const GF_ALPHABET = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';

header('Content-Type: application/json; charset=utf-8');
header('Cache-Control: no-store');
header('X-Content-Type-Options: nosniff');
header('Referrer-Policy: no-referrer');

function gf_reply(int $status, array $body): void
{
    http_response_code($status);
    echo json_encode($body, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
    exit;
}

function gf_random_id(int $length): string
{
    $out = '';
    $max = strlen(GF_ALPHABET) - 1;
    for ($i = 0; $i < $length; $i++) $out .= GF_ALPHABET[random_int(0, $max)];
    return $out;
}

function gf_clean_string($value, int $max): ?string
{
    if (!is_string($value)) return null;
    $value = trim(preg_replace('/[\x00-\x1f\x7f]/u', '', $value) ?? ''); // null on invalid UTF-8
    if ($value === '') return null;
    $length = function_exists('mb_strlen') ? mb_strlen($value, 'UTF-8') : preg_match_all('/./us', $value);
    return $length > $max ? null : $value;
}

function gf_short_id($value): bool
{
    return is_string($value) && preg_match('/^[A-Za-z0-9_-]{1,40}$/', $value) === 1;
}

function gf_dir(string $sub): string
{
    global $GF;
    $dir = $GF['data_dir'] . '/' . $sub;
    if (!is_dir($dir) && !@mkdir($dir, 0700, true) && !is_dir($dir)) {
        gf_reply(500, ['type' => 'error', 'code' => 'storage', 'message' => 'Cannot create the data folder. Check write permissions.']);
    }
    return $dir;
}

function gf_room_path(string $roomId): string
{
    return gf_dir('rooms') . '/' . $roomId . '.php';
}

function gf_load(string $path): ?array
{
    $raw = @file_get_contents($path);
    if ($raw === false || strlen($raw) <= strlen(GF_GUARD)) return null;
    $data = json_decode(substr($raw, strlen(GF_GUARD)), true);
    return is_array($data) ? $data : null;
}

function gf_save(string $path, array $data): bool
{
    $json = json_encode($data, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_INVALID_UTF8_SUBSTITUTE);
    if ($json === false) return false;
    $tmp = $path . '.' . bin2hex(random_bytes(6)) . '.tmp.php';
    if (@file_put_contents($tmp, GF_GUARD . $json) === false) return false;
    if (!@rename($tmp, $path)) {
        @unlink($tmp);
        return false;
    }
    return true;
}

/** Takes the lock of $path (a directory next to it). Returns its name, or null after 5 s. */
function gf_lock(string $path): ?string
{
    $lock = $path . '.lock';
    $start = microtime(true);
    while (!@mkdir($lock, 0700)) {
        clearstatcache(true, $lock);
        $since = @filemtime($lock);
        if ($since && time() - $since > 10) { // left behind by a crashed request
            @rmdir($lock);
            continue;
        }
        if (microtime(true) - $start > 5) return null;
        usleep(15000);
    }
    return $lock;
}

function gf_unlock(string $lock): void
{
    @rmdir($lock);
}

function gf_busy(): void
{
    gf_reply(503, gf_error('busy', 'The server is busy, try again.'));
}

/**
 * Locks a room and runs $fn(&$room), which returns [$result, $dirty]; the room
 * is saved when $dirty is true. Returns null when the room does not exist.
 */
function gf_with_room(string $roomId, callable $fn)
{
    $path = gf_room_path($roomId);
    if (!is_file($path)) return null;
    $lock = gf_lock($path);
    if ($lock === null) gf_busy();
    try {
        $room = gf_load($path);
        if ($room === null) {
            usleep(50000);
            clearstatcache(true, $path);
            if (!is_file($path)) return null;
            $room = gf_load($path);
            if ($room === null) gf_busy();
        }
        [$result, $dirty] = $fn($room);
        if ($dirty && !gf_save($path, $room)) gf_busy();
        return $result;
    } finally {
        gf_unlock($lock);
    }
}

// ---------------------------------------------------------------- aliases
// A room alias is a second, easy-to-share name (?r=<alias>), stored as
// data/aliases/<alias>.php holding the room id. An alias counts as taken only
// while its room exists, is open and still uses it.

function gf_normalize_alias($value): ?string
{
    if (!is_string($value)) return null;
    $alias = strtolower(trim($value));
    if (!preg_match('/^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/', $alias) || strpos($alias, '--') !== false) return null;
    return $alias;
}

function gf_alias_path(string $alias): string
{
    return gf_dir('aliases') . '/' . $alias . '.php';
}

/** Room id that $alias opens, or null if it is free. */
function gf_alias_room(string $alias): ?string
{
    $entry = gf_load(gf_alias_path($alias));
    if (!$entry || !isset($entry['roomId']) || !preg_match('/^[A-Za-z0-9]{1,40}$/', (string)$entry['roomId'])) return null;
    $room = gf_load(gf_room_path($entry['roomId']));
    if (!$room || !empty($room['closed']) || ($room['alias'] ?? null) !== $alias) return null;
    return $entry['roomId'];
}

function gf_words(): array
{
    $words = @json_decode((string)@file_get_contents(__DIR__ . '/words.json'), true);
    return is_array($words) && $words ? $words : ['room'];
}

/** A free dictionary word, or word-NN when many are taken. Call with the alias lock held. */
function gf_pick_alias(): string
{
    $words = gf_words();
    for ($i = 0; $i < 20; $i++) {
        $word = $words[random_int(0, count($words) - 1)];
        if (gf_alias_room($word) === null) return $word;
    }
    for (;;) {
        $alias = $words[random_int(0, count($words) - 1)] . '-' . random_int(10, 999);
        if (gf_alias_room($alias) === null) return $alias;
    }
}

function gf_alias_lock(): string
{
    $lock = gf_lock(gf_dir('aliases') . '/all');
    if ($lock === null) gf_busy();
    return $lock;
}

function gf_release_alias(string $alias, string $roomId): void
{
    $entry = gf_load(gf_alias_path($alias));
    if ($entry && ($entry['roomId'] ?? null) === $roomId) @unlink(gf_alias_path($alias));
}

function gf_rate_limit_lookups(): bool
{
    global $GF;
    $path = gf_dir('limits') . '/lookups.php';
    $lock = gf_lock($path);
    if ($lock === null) gf_busy();
    $data = gf_load($path) ?? [];
    $now = time();
    foreach ($data as $key => $stamps) {
        $data[$key] = array_values(array_filter($stamps, function ($t) use ($now) { return $t > $now - 60; }));
        if (!$data[$key]) unset($data[$key]);
    }
    $key = 'ip' . hash('sha256', gf_client_ip());
    $recent = $data[$key] ?? [];
    $allowed = count($recent) < $GF['alias_lookups_per_minute'];
    if ($allowed) $data[$key] = array_merge($recent, [$now]);
    gf_save($path, $data);
    gf_unlock($lock);
    return $allowed;
}

function gf_client_ip(): string
{
    return (string)($_SERVER['REMOTE_ADDR'] ?? 'unknown');
}

function gf_rate_limit_room_creation(): bool
{
    global $GF;
    $path = gf_dir('limits') . '/rooms.php';
    $lock = gf_lock($path);
    if ($lock === null) gf_busy();
    $data = gf_load($path) ?? [];
    $now = time();
    foreach ($data as $key => $stamps) {
        $data[$key] = array_values(array_filter($stamps, function ($t) use ($now) { return $t > $now - 3600; }));
        if (!$data[$key]) unset($data[$key]);
    }
    $key = 'ip' . hash('sha256', gf_client_ip());
    $recent = $data[$key] ?? [];
    $allowed = count($recent) < $GF['rooms_per_hour_per_ip'];
    if ($allowed) {
        $recent[] = $now;
        $data[$key] = $recent;
    }
    gf_save($path, $data);
    gf_unlock($lock);
    return $allowed;
}

function gf_garbage_collect(): void
{
    global $GF;
    $now = time();
    $dir = gf_dir('rooms');
    foreach (glob($dir . '/*.tmp.php') ?: [] as $path) {
        if ($now - (int)@filemtime($path) > 600) @unlink($path); // left by a crashed request
    }
    foreach (glob($dir . '/*.lock', GLOB_ONLYDIR) ?: [] as $path) {
        if ($now - (int)@filemtime($path) > 600) @rmdir($path);
    }
    foreach (glob($dir . '/*.php') ?: [] as $path) {
        if (substr($path, -8) === '.tmp.php') continue;
        $age = $now - (int)@filemtime($path);
        if ($age < $GF['empty_room_ttl'] + $GF['peer_timeout']) continue;
        // Untouched for 24 h: nobody polled it, so it has been empty that long.
        // Closed rooms are kept a little longer so their link says "closed".
        $room = gf_load($path);
        if ($room && !empty($room['closed']) && $age < $GF['closed_room_ttl']) continue;
        @unlink($path);
    }
    foreach (glob(gf_dir('aliases') . '/*.php') ?: [] as $path) {
        if (substr($path, -8) === '.tmp.php') {
            if ($now - (int)@filemtime($path) > 600) @unlink($path);
            continue;
        }
        if ($now - (int)@filemtime($path) < 600) continue; // may be in the middle of a change
        if (gf_alias_room(basename($path, '.php')) === null) @unlink($path);
    }
}

// ---------------------------------------------------------------- room logic

function gf_public_peer(string $peerId, array $peer): array
{
    return ['peerId' => $peerId, 'nick' => $peer['nick'], 'isOwner' => (bool)$peer['isOwner']];
}

function gf_public_file(array $file): array
{
    return [
        'fileId' => $file['fileId'],
        'name' => $file['name'],
        'size' => $file['size'],
        'mime' => $file['mime'],
        'ownerPeerId' => $file['ownerPeerId'],
    ];
}

function gf_push(array &$room, string $peerId, array $message): void
{
    global $GF;
    if (!isset($room['peers'][$peerId])) return;
    $room['queues'][$peerId][] = $message;
    $excess = count($room['queues'][$peerId]) - $GF['max_queue'];
    if ($excess > 0) array_splice($room['queues'][$peerId], 0, $excess);
}

function gf_broadcast(array &$room, array $message, ?string $except = null): void
{
    foreach (array_keys($room['peers']) as $peerId) {
        $peerId = (string)$peerId;
        if ($peerId !== $except) gf_push($room, $peerId, $message);
    }
}

function gf_remove_peer(array &$room, string $peerId): void
{
    if (!isset($room['peers'][$peerId])) return;
    $nick = $room['peers'][$peerId]['nick'];
    unset($room['peers'][$peerId], $room['queues'][$peerId]);
    foreach ($room['files'] as $fileId => $file) {
        if ($file['ownerPeerId'] === $peerId) unset($room['files'][$fileId]);
    }
    gf_broadcast($room, ['type' => 'peer_left', 'peerId' => $peerId, 'nick' => $nick]);
}

function gf_expire_peers(array &$room): bool
{
    global $GF;
    $changed = false;
    $limit = time() - $GF['peer_timeout'];
    foreach ($room['peers'] as $peerId => $peer) {
        if ($peer['lastSeen'] < $limit) {
            gf_remove_peer($room, (string)$peerId);
            $changed = true;
        }
    }
    foreach ($room['kicked'] ?? [] as $kickedId => $at) {
        if ($at <= time() - $GF['kick_ban']) {
            unset($room['kicked'][$kickedId]);
            $changed = true;
        }
    }
    foreach ($room['bans'] as $clientId => $until) {
        if ($until <= time()) {
            unset($room['bans'][$clientId]);
            $changed = true;
        }
    }
    return $changed;
}

function gf_error(string $code, string $message): array
{
    return ['type' => 'error', 'code' => $code, 'message' => $message];
}

/** Handles one message from $peerId. Returns true when the room was closed. */
function gf_handle(array &$room, string $peerId, array $msg): bool
{
    global $GF;
    $peer = &$room['peers'][$peerId];
    $type = $msg['type'] ?? null;

    switch ($type) {
        case 'announce':
            $name = gf_clean_string($msg['name'] ?? null, 255);
            $size = $msg['size'] ?? null;
            $mime = (isset($msg['mime']) && is_string($msg['mime']) && strlen($msg['mime']) <= 127) ? $msg['mime'] : '';
            if (!gf_short_id($msg['fileId'] ?? null) || $name === null || !is_int($size) || $size < 0) {
                gf_push($room, $peerId, gf_error('bad_request', 'Invalid file.'));
                break;
            }
            $fileId = $msg['fileId'];
            if (isset($room['files'][$fileId])) {
                gf_push($room, $peerId, gf_error('bad_request', 'Duplicate file id.'));
                break;
            }
            $mine = 0;
            foreach ($room['files'] as $f) if ($f['ownerPeerId'] === $peerId) $mine++;
            if ($mine >= $GF['files_per_peer']) {
                gf_push($room, $peerId, gf_error('too_many_files', 'Too many files.'));
                break;
            }
            $file = ['fileId' => $fileId, 'name' => $name, 'size' => $size, 'mime' => $mime, 'ownerPeerId' => $peerId];
            $room['files'][$fileId] = $file;
            gf_broadcast($room, ['type' => 'file_added'] + gf_public_file($file));
            break;

        case 'unannounce':
            $fileId = $msg['fileId'] ?? null;
            if (is_string($fileId) && isset($room['files'][$fileId]) && $room['files'][$fileId]['ownerPeerId'] === $peerId) {
                unset($room['files'][$fileId]);
                gf_broadcast($room, ['type' => 'file_removed', 'fileId' => $fileId]);
            }
            break;

        case 'signal':
            $to = $msg['to'] ?? null;
            if (!is_string($to) || $to === $peerId || !isset($room['peers'][$to])) {
                gf_push($room, $peerId, gf_error('peer_gone', 'That person left the room.'));
                break;
            }
            if (!gf_short_id($msg['transferId'] ?? null) || !gf_short_id($msg['fileId'] ?? null)) {
                gf_push($room, $peerId, gf_error('bad_request', 'Invalid signal.'));
                break;
            }
            gf_push($room, $to, [
                'type' => 'signal',
                'from' => $peerId,
                'transferId' => $msg['transferId'],
                'fileId' => $msg['fileId'],
                'data' => $msg['data'] ?? null,
            ]);
            break;

        case 'rename':
            $nick = gf_clean_string($msg['nick'] ?? null, 32);
            if ($nick === null) {
                gf_push($room, $peerId, gf_error('bad_request', 'Invalid nickname.'));
                break;
            }
            $peer['nick'] = $nick;
            gf_broadcast($room, ['type' => 'peer_renamed', 'peerId' => $peerId, 'nick' => $nick]);
            break;

        case 'remove_file':
            if (!$peer['isOwner']) {
                gf_push($room, $peerId, gf_error('forbidden', 'Only the room owner can do that.'));
                break;
            }
            $fileId = $msg['fileId'] ?? null;
            if (is_string($fileId) && isset($room['files'][$fileId])) {
                unset($room['files'][$fileId]);
                gf_broadcast($room, ['type' => 'file_removed', 'fileId' => $fileId]);
            }
            break;

        case 'kick':
            if (!$peer['isOwner']) {
                gf_push($room, $peerId, gf_error('forbidden', 'Only the room owner can do that.'));
                break;
            }
            $target = $msg['peerId'] ?? null;
            if (!is_string($target) || $target === $peerId || !isset($room['peers'][$target])) break;
            $clientId = $room['peers'][$target]['clientId'];
            if ($clientId) $room['bans'][$clientId] = time() + $GF['kick_ban'];
            $room['kicked'][$target] = time();
            gf_remove_peer($room, $target);
            break;

        case 'set_alias':
            if (!$peer['isOwner']) {
                gf_push($room, $peerId, gf_error('forbidden', 'Only the room owner can do that.'));
                break;
            }
            $alias = gf_normalize_alias($msg['alias'] ?? null);
            if ($alias === null) {
                gf_push($room, $peerId, gf_error('alias_invalid', 'Use 3 to 32 letters, digits or hyphens.'));
                break;
            }
            if ($alias === ($room['alias'] ?? null)) {
                gf_push($room, $peerId, ['type' => 'alias_changed', 'alias' => $alias]);
                break;
            }
            $lock = gf_alias_lock();
            if (gf_alias_room($alias) !== null) {
                gf_unlock($lock);
                gf_push($room, $peerId, gf_error('alias_taken', 'This alias is already used by another room.'));
                break;
            }
            if (!gf_save(gf_alias_path($alias), ['roomId' => $room['id']])) {
                gf_unlock($lock);
                gf_push($room, $peerId, gf_error('storage', 'Cannot save the alias.'));
                break;
            }
            if (!empty($room['alias'])) gf_release_alias($room['alias'], $room['id']);
            gf_unlock($lock);
            $room['alias'] = $alias;
            gf_broadcast($room, ['type' => 'alias_changed', 'alias' => $alias]);
            break;

        case 'close_room':
            if (!$peer['isOwner']) {
                gf_push($room, $peerId, gf_error('forbidden', 'Only the room owner can do that.'));
                break;
            }
            $room['closed'] = true;
            $room['closedAt'] = time();
            if (!empty($room['alias'])) gf_release_alias($room['alias'], $room['id']);
            $room['peers'] = [];
            $room['files'] = [];
            $room['queues'] = [];
            return true;

        case 'ping':
            break;

        default:
            gf_push($room, $peerId, gf_error('bad_request', 'Unknown message type.'));
    }
    return false;
}

// ---------------------------------------------------------------- actions

function gf_body(): array
{
    global $GF;
    $raw = file_get_contents('php://input', false, null, 0, $GF['max_body'] + 1);
    if ($raw === false || strlen($raw) > $GF['max_body']) gf_reply(413, gf_error('too_large', 'Request too large.'));
    $data = json_decode($raw, true);
    return is_array($data) ? $data : [];
}

function gf_room_id($value): string
{
    if (!is_string($value) || !preg_match('/^[A-Za-z0-9]{1,40}$/', $value)) {
        gf_reply(404, gf_error('room_not_found', 'This room does not exist.'));
    }
    return $value;
}

$action = $_GET['action'] ?? '';
$method = $_SERVER['REQUEST_METHOD'] ?? 'GET';

if ($action === 'config') {
    gf_reply(200, ['backend' => 'php', 'iceServers' => $GF['ice_servers']]);
}

if ($action === 'alias') {
    // Is this alias valid and free? Which room does it open?
    if (!gf_rate_limit_lookups()) gf_reply(429, ['error' => 'rate_limited']);
    $alias = gf_normalize_alias($_GET['name'] ?? null);
    if ($alias === null) gf_reply(200, ['valid' => false, 'available' => false]);
    $roomId = gf_alias_room($alias);
    gf_reply(200, $roomId === null
        ? ['alias' => $alias, 'valid' => true, 'available' => true]
        : ['alias' => $alias, 'valid' => true, 'available' => false, 'roomId' => $roomId]);
}

if ($method !== 'POST') gf_reply(405, gf_error('method_not_allowed', 'Use POST.'));

switch ($action) {
    case 'create': {
        if (!gf_rate_limit_room_creation()) gf_reply(429, ['error' => 'rate_limited']);
        if (random_int(1, 10) === 1) gf_garbage_collect();
        do {
            $roomId = gf_random_id(10);
            $path = gf_room_path($roomId);
        } while (is_file($path));
        $ownerToken = rtrim(strtr(base64_encode(random_bytes(16)), '+/', '-_'), '=');
        $lock = gf_alias_lock();
        $alias = gf_pick_alias();
        $room = [
            'id' => $roomId,
            'alias' => $alias,
            'ownerTokenHash' => hash('sha256', $ownerToken),
            'createdAt' => time(),
            'closed' => false,
            'peers' => [],
            'files' => [],
            'queues' => [],
            'bans' => [],
            'kicked' => [],
        ];
        $saved = gf_save($path, $room) && gf_save(gf_alias_path($alias), ['roomId' => $roomId]);
        gf_unlock($lock);
        if (!$saved) gf_reply(500, gf_error('storage', 'Cannot write the room. Check that data/ is writable.'));
        gf_reply(201, ['roomId' => $roomId, 'ownerToken' => $ownerToken, 'alias' => $alias]);
    }

    case 'join': {
        $body = gf_body();
        $roomId = gf_room_id($body['roomId'] ?? null);
        $result = gf_with_room($roomId, function (array &$room) use ($body, $GF) {
            if (!empty($room['closed'])) return [[410, gf_error('room_closed', 'This room was closed.')], false];
            $dirty = gf_expire_peers($room);
            $clientId = gf_short_id($body['clientId'] ?? null) ? $body['clientId'] : null;
            if ($clientId && isset($room['bans'][$clientId]) && $room['bans'][$clientId] > time()) {
                return [[403, gf_error('kicked', 'You were removed from this room.')], $dirty];
            }
            if (count($room['peers']) >= $GF['peers_per_room']) {
                return [[403, gf_error('room_full', 'This room is full.')], $dirty];
            }
            $token = $body['ownerToken'] ?? null;
            $isOwner = is_string($token) && strlen($token) <= 64 && hash_equals($room['ownerTokenHash'], hash('sha256', $token));
            $peerId = 'p' . gf_random_id(11);
            $secret = bin2hex(random_bytes(16));
            $room['peers'][$peerId] = [
                'nick' => gf_clean_string($body['nick'] ?? null, 32) ?? 'Guest',
                'isOwner' => $isOwner,
                'clientId' => $clientId,
                'secretHash' => hash('sha256', $secret),
                'lastSeen' => time(),
            ];
            $room['queues'][$peerId] = [];
            gf_broadcast($room, ['type' => 'peer_joined'] + gf_public_peer($peerId, $room['peers'][$peerId]), $peerId);
            $peers = [];
            foreach ($room['peers'] as $id => $p) $peers[] = gf_public_peer((string)$id, $p);
            $files = [];
            foreach ($room['files'] as $f) $files[] = gf_public_file($f);
            $welcome = [
                'type' => 'welcome',
                'roomId' => $room['id'],
                'alias' => $room['alias'] ?? null,
                'peerId' => $peerId,
                'isOwner' => $isOwner,
                'peers' => $peers,
                'files' => $files,
            ];
            return [[200, ['secret' => $secret, 'messages' => [$welcome]]], true];
        });
        if ($result === null) gf_reply(404, gf_error('room_not_found', 'This room does not exist.'));
        gf_reply($result[0], $result[1]);
    }

    case 'sync': {
        $body = gf_body();
        $roomId = gf_room_id($body['roomId'] ?? null);
        $peerId = is_string($body['peerId'] ?? null) ? $body['peerId'] : '';
        $secret = is_string($body['secret'] ?? null) ? $body['secret'] : '';
        $messages = is_array($body['messages'] ?? null) ? array_slice($body['messages'], 0, $GF['max_batch']) : [];
        $result = gf_with_room($roomId, function (array &$room) use ($peerId, $secret, $messages) {
            if (!empty($room['closed'])) return [[410, gf_error('room_closed', 'This room was closed.')], false];
            if (isset($room['kicked'][$peerId])) {
                return [[403, gf_error('kicked', 'You were removed from this room.')], false];
            }
            $peer = $room['peers'][$peerId] ?? null;
            if (!$peer || !hash_equals($peer['secretHash'], hash('sha256', $secret))) {
                return [[409, gf_error('unknown_peer', 'Join the room again.')], false];
            }
            $dirty = gf_expire_peers($room);
            if (time() - $peer['lastSeen'] >= 5) {
                $room['peers'][$peerId]['lastSeen'] = time();
                $dirty = true;
            }
            foreach ($messages as $msg) {
                if (!is_array($msg)) continue;
                $dirty = true;
                if (gf_handle($room, $peerId, $msg)) {
                    return [[410, gf_error('room_closed', 'The owner closed this room.')], true];
                }
            }
            $out = $room['queues'][$peerId] ?? [];
            if ($out) {
                $room['queues'][$peerId] = [];
                $dirty = true;
            }
            return [[200, ['messages' => $out]], $dirty];
        });
        if ($result === null) gf_reply(404, gf_error('room_not_found', 'This room does not exist.'));
        gf_reply($result[0], $result[1]);
    }

    case 'leave': {
        $body = gf_body();
        $roomId = gf_room_id($body['roomId'] ?? null);
        $peerId = is_string($body['peerId'] ?? null) ? $body['peerId'] : '';
        $secret = is_string($body['secret'] ?? null) ? $body['secret'] : '';
        gf_with_room($roomId, function (array &$room) use ($peerId, $secret) {
            $peer = $room['peers'][$peerId] ?? null;
            if (!$peer || !hash_equals($peer['secretHash'], hash('sha256', $secret))) return [null, false];
            gf_remove_peer($room, $peerId);
            return [null, true];
        });
        gf_reply(200, ['ok' => true]);
    }

    default:
        gf_reply(400, gf_error('bad_request', 'Unknown action.'));
}
