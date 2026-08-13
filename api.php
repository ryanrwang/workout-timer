<?php
header('Content-Type: application/json');
header('Cache-Control: no-store');

$DATA_DIR = __DIR__ . '/data/users/';
$RATE_FILE = __DIR__ . '/data/ratelimit.json';
$COOKIE_NAME = 'wt_token';
$COOKIE_DAYS = 365;
$MAX_PAYLOAD_BYTES = 1048576; // 1 MB — real payloads are ~5 KB compact

// The session log is permanent, so it does NOT ride the whole-blob `save`
// path — that would re-upload every workout ever recorded on each keystroke,
// and would blow the ~64 KB sendBeacon ceiling that the close-the-tab flush
// depends on. It syncs incrementally through `action=sessions` instead.
$MAX_SESSIONS = 20000;      // ~40 years at 3 workouts/week; a runaway backstop
$MAX_TOMBSTONES = 5000;     // deletions to remember before forgetting the oldest

// Login throttle: a token + PIN pair with no attempt limit can be brute-forced
// offline-style over the network, and PINs are short by design.
$LOGIN_MAX_PER_TOKEN = 5;    // wrong PINs for one token before a cooldown
$LOGIN_MAX_PER_IP = 20;      // wrong PINs from one address across all tokens
$LOGIN_WINDOW = 900;         // 15 minutes
// Registration throttle: each account creates a file, so uncapped signups are
// a way to fill the host's disk.
$REGISTER_MAX_PER_IP = 10;
$REGISTER_WINDOW = 3600;     // 1 hour

// Ensure data directory exists
if (!is_dir($DATA_DIR)) {
    mkdir($DATA_DIR, 0755, true);
}

$action = $_GET['action'] ?? '';
$method = $_SERVER['REQUEST_METHOD'];

// Reject oversized request bodies before reading them
if ($method === 'POST' && isset($_SERVER['CONTENT_LENGTH']) && (int)$_SERVER['CONTENT_LENGTH'] > $MAX_PAYLOAD_BYTES) {
    respond(['error' => 'Payload too large'], 413);
}

// Helper: validate token format (hex only, 32 chars)
function validToken($token) {
    // is_string guards against array input via ?token[]=, cookies, or JSON bodies
    return is_string($token) && preg_match('/^[a-f0-9]{32}$/', $token) === 1;
}

// Helper: get user file path
function userFile($token) {
    global $DATA_DIR;
    if (!validToken($token)) return false;
    return $DATA_DIR . $token . '.json';
}

// Helper: read user file with shared lock
function readUser($token) {
    $file = userFile($token);
    if (!$file || !file_exists($file)) return false;
    $fp = fopen($file, 'r');
    if (!$fp) return false;
    flock($fp, LOCK_SH);
    $content = stream_get_contents($fp);
    flock($fp, LOCK_UN);
    fclose($fp);
    return json_decode($content, true);
}

// Helper: write user file with exclusive lock
function writeUser($token, $userData) {
    $file = userFile($token);
    if (!$file) return false;
    // Encode before truncating — an encode failure must not wipe the file.
    // No JSON_PRETTY_PRINT: nothing reads this by eye, and the padding tripled
    // both the file size and the decode cost on every check/load/save.
    $json = json_encode($userData);
    if ($json === false) return false;
    $fp = fopen($file, 'c');
    if (!$fp) return false;
    flock($fp, LOCK_EX);
    ftruncate($fp, 0);
    rewind($fp);
    $written = fwrite($fp, $json);
    fflush($fp);
    flock($fp, LOCK_UN);
    fclose($fp);
    return $written === strlen($json);
}

// Read-modify-write under ONE exclusive lock.
//
// readUser() takes a shared lock and releases it before writeUser() takes its
// own — fine for `save`, which overwrites wholesale and is last-write-wins by
// design, but a lost update for anything that merges. Two devices finishing a
// workout at the same moment would each read the same base and the second
// write would erase the first's session. $fn receives the decoded user by
// reference and mutates it in place; its return value is passed back out.
function updateUserLocked($token, callable $fn) {
    $file = userFile($token);
    if (!$file || !file_exists($file)) return null;
    $fp = fopen($file, 'c+');
    if (!$fp) return null;
    flock($fp, LOCK_EX);
    $content = stream_get_contents($fp);
    $user = json_decode($content === false ? '' : $content, true);
    if (!is_array($user)) {
        flock($fp, LOCK_UN);
        fclose($fp);
        return null;
    }
    $result = $fn($user);
    // Encode before truncating — a failure here must not wipe the account
    $json = json_encode($user);
    if ($json === false) {
        flock($fp, LOCK_UN);
        fclose($fp);
        return null;
    }
    ftruncate($fp, 0);
    rewind($fp);
    fwrite($fp, $json);
    fflush($fp);
    flock($fp, LOCK_UN);
    fclose($fp);
    return $result;
}

// Helper: detect if connection is HTTPS (handles proxies)
function isSecure() {
    if (!empty($_SERVER['HTTPS']) && $_SERVER['HTTPS'] !== 'off') return true;
    if (!empty($_SERVER['HTTP_X_FORWARDED_PROTO']) && $_SERVER['HTTP_X_FORWARDED_PROTO'] === 'https') return true;
    if (!empty($_SERVER['HTTP_X_FORWARDED_SSL']) && $_SERVER['HTTP_X_FORWARDED_SSL'] === 'on') return true;
    if (isset($_SERVER['SERVER_PORT']) && $_SERVER['SERVER_PORT'] == 443) return true;
    return false;
}

// Helper: set auth cookie
function setTokenCookie($token) {
    global $COOKIE_NAME, $COOKIE_DAYS;
    setcookie($COOKIE_NAME, $token, [
        'expires' => time() + ($COOKIE_DAYS * 86400),
        'path' => '/',
        'httponly' => true,
        'samesite' => 'Lax',
        'secure' => isSecure()
    ]);
}

// Helper: get token from cookie, Authorization header, or query param (fallback chain)
function getTokenFromCookie() {
    global $COOKIE_NAME;
    // 1. Try cookie first
    $token = $_COOKIE[$COOKIE_NAME] ?? null;
    if ($token && validToken($token)) return $token;
    // 2. Fallback: Bearer token from Authorization header
    $auth = $_SERVER['HTTP_AUTHORIZATION'] ?? $_SERVER['REDIRECT_HTTP_AUTHORIZATION'] ?? '';
    if (preg_match('/^Bearer\s+([a-f0-9]{32})$/', $auth, $m)) {
        return $m[1];
    }
    // 3. Fallback: token query parameter (for sendBeacon which can't set headers)
    $qtoken = $_GET['token'] ?? null;
    if ($qtoken && validToken($qtoken)) return $qtoken;
    return null;
}

// Helper: send JSON response
function respond($data, $code = 200) {
    http_response_code($code);
    echo json_encode($data);
    exit;
}

// --- RATE LIMITING ---
// One small JSON file holds every counter, pruned on each write so it can't
// grow without bound. Keys are hashed: the file should never hold a raw IP or
// a raw account token.
//
// REMOTE_ADDR only — X-Forwarded-For is client-supplied, so trusting it would
// let an attacker reset their own counter by rotating a header.

function rateKey($parts) {
    return substr(hash('sha256', implode('|', $parts)), 0, 32);
}

function clientIp() {
    return $_SERVER['REMOTE_ADDR'] ?? 'unknown';
}

// Run $fn against the counter store under an exclusive lock and persist the result.
function rateWith(callable $fn) {
    global $RATE_FILE;
    // Suppressed: this response is JSON, and a PHP warning printed ahead of it
    // would corrupt the body on any host with display_errors on.
    $dir = dirname($RATE_FILE);
    if (!is_dir($dir)) @mkdir($dir, 0755, true);

    // Storage unavailable — fail open rather than locking anyone out. The empty
    // store needs to be a variable: $fn takes it by reference, and PHP raises a
    // fatal Error if a literal is passed to a by-reference parameter.
    $fp = @fopen($RATE_FILE, 'c+');
    if (!$fp) {
        $empty = [];
        return $fn($empty);
    }
    flock($fp, LOCK_EX);
    $raw = stream_get_contents($fp);
    $store = json_decode($raw === false ? '' : $raw, true);
    if (!is_array($store)) $store = [];

    // Prune expired entries on every touch — this is the garbage collection
    $now = time();
    foreach ($store as $k => $entry) {
        if (!is_array($entry) || !isset($entry['exp']) || $entry['exp'] <= $now) {
            unset($store[$k]);
        }
    }

    $result = $fn($store);

    $json = json_encode($store);
    if ($json !== false) {
        ftruncate($fp, 0);
        rewind($fp);
        fwrite($fp, $json);
        fflush($fp);
    }
    flock($fp, LOCK_UN);
    fclose($fp);
    return $result;
}

// True when $key has already used up its allowance.
function rateBlocked($key, $max) {
    return rateWith(function (&$store) use ($key, $max) {
        return isset($store[$key]) && ($store[$key]['n'] ?? 0) >= $max;
    });
}

// Record one failed attempt against $key.
function rateHit($key, $window) {
    rateWith(function (&$store) use ($key, $window) {
        $now = time();
        if (!isset($store[$key])) {
            $store[$key] = ['n' => 0, 'exp' => $now + $window];
        }
        $store[$key]['n']++;
        return null;
    });
}

// Wipe a counter after the attempt it guards succeeds.
function rateClear($key) {
    rateWith(function (&$store) use ($key) {
        unset($store[$key]);
        return null;
    });
}

// --- ROUTES ---

switch ($action) {

    // Register a new user
    case 'register':
        if ($method !== 'POST') respond(['error' => 'POST required'], 405);

        $regKey = rateKey(['register', clientIp()]);
        if (rateBlocked($regKey, $REGISTER_MAX_PER_IP)) {
            respond(['error' => 'Too many accounts created. Try again later.'], 429);
        }

        $input = json_decode(file_get_contents('php://input'), true);
        if (!is_array($input)) {
            respond(['error' => 'Invalid JSON body'], 400);
        }
        $name = $input['name'] ?? '';
        $pin = $input['pin'] ?? '';
        if (!is_string($name) || !is_string($pin)) {
            respond(['error' => 'Invalid input'], 400);
        }
        $name = trim($name);

        if ($name === '' || strlen($name) > 50) {
            respond(['error' => 'Name required (max 50 chars)'], 400);
        }
        if (strlen($pin) < 4) {
            respond(['error' => 'PIN must be at least 4 characters'], 400);
        }

        // Generate unique token
        $token = bin2hex(random_bytes(16));

        $userData = [
            'name' => $name,
            'pin_hash' => password_hash($pin, PASSWORD_BCRYPT),
            'created' => date('c'),
            'data' => null
        ];

        if (!writeUser($token, $userData)) {
            respond(['error' => 'Failed to create user'], 500);
        }

        // Count successful signups too — the disk-fill risk is the files
        // themselves, not failed attempts.
        rateHit($regKey, $REGISTER_WINDOW);

        setTokenCookie($token);
        respond(['token' => $token, 'name' => $name]);
        break;

    // Login with token + PIN (for new devices)
    case 'login':
        if ($method !== 'POST') respond(['error' => 'POST required'], 405);

        $input = json_decode(file_get_contents('php://input'), true);
        if (!is_array($input)) {
            respond(['error' => 'Invalid JSON body'], 400);
        }
        $token = $input['token'] ?? '';
        $pin = $input['pin'] ?? '';
        if (!is_string($pin)) {
            respond(['error' => 'Invalid input'], 400);
        }

        if (!validToken($token)) {
            respond(['error' => 'Invalid token'], 400);
        }

        // Two counters: per-token stops guessing one account's PIN, per-IP
        // stops the same attacker working through many tokens. Checked before
        // the user lookup so a blocked caller learns nothing about which
        // tokens exist.
        $tokenKey = rateKey(['login', $token]);
        $ipKey = rateKey(['login-ip', clientIp()]);
        if (rateBlocked($tokenKey, $LOGIN_MAX_PER_TOKEN) || rateBlocked($ipKey, $LOGIN_MAX_PER_IP)) {
            respond(['error' => 'Too many attempts. Try again in 15 minutes.'], 429);
        }

        $user = readUser($token);
        if (!$user || !isset($user['pin_hash']) || !is_string($user['pin_hash'])) {
            rateHit($tokenKey, $LOGIN_WINDOW);
            rateHit($ipKey, $LOGIN_WINDOW);
            respond(['error' => 'User not found'], 404);
        }

        if (!password_verify($pin, $user['pin_hash'])) {
            rateHit($tokenKey, $LOGIN_WINDOW);
            rateHit($ipKey, $LOGIN_WINDOW);
            respond(['error' => 'Wrong PIN'], 403);
        }

        // Correct PIN clears the token counter, so a typo streak costs the
        // real owner nothing once they get in.
        rateClear($tokenKey);

        setTokenCookie($token);
        respond(['name' => $user['name']]);
        break;

    // Check if current cookie is valid
    case 'check':
        $token = getTokenFromCookie();
        if (!$token || !validToken($token)) {
            respond(['error' => 'Not authenticated'], 401);
        }

        $user = readUser($token);
        if (!$user) {
            respond(['error' => 'User not found'], 404);
        }

        respond(['name' => $user['name'], 'token' => $token]);
        break;

    // Save user data
    case 'save':
        if ($method !== 'POST') respond(['error' => 'POST required'], 405);

        $token = getTokenFromCookie();
        if (!$token || !validToken($token)) {
            respond(['error' => 'Not authenticated'], 401);
        }

        $user = readUser($token);
        if (!$user) {
            respond(['error' => 'User not found'], 404);
        }

        $input = json_decode(file_get_contents('php://input'), true);
        if ($input === null) {
            respond(['error' => 'Invalid JSON body'], 400);
        }

        $user['data'] = $input;

        if (!writeUser($token, $user)) {
            respond(['error' => 'Failed to save'], 500);
        }

        respond(['ok' => true]);
        break;

    // Load user data
    case 'load':
        $token = getTokenFromCookie();
        if (!$token || !validToken($token)) {
            respond(['error' => 'Not authenticated'], 401);
        }

        $user = readUser($token);
        if (!$user) {
            respond(['error' => 'User not found'], 404);
        }

        respond(['name' => $user['name'], 'data' => $user['data']]);
        break;

    // Sync the workout session log — push changes and pull what's new in one
    // round trip. Unlike `save`, this MERGES rather than overwrites, so two
    // devices can each record workouts offline without either erasing the
    // other. Records are unioned by id; the higher `mod` wins a collision.
    //
    // Every stored record carries `_seq`, a counter with a single writer (this
    // endpoint). Clients pull with `since=<highest _seq seen>`, so incremental
    // sync never depends on two devices' clocks agreeing — only on this
    // counter. `since=0` returns everything, which is how a new device starts.
    case 'sessions':
        if ($method !== 'POST') respond(['error' => 'POST required'], 405);

        $token = getTokenFromCookie();
        if (!$token || !validToken($token)) {
            respond(['error' => 'Not authenticated'], 401);
        }

        $input = json_decode(file_get_contents('php://input'), true);
        if (!is_array($input)) {
            respond(['error' => 'Invalid JSON body'], 400);
        }
        $inSessions = is_array($input['sessions'] ?? null) ? $input['sessions'] : [];
        $inDeleted  = is_array($input['deleted'] ?? null) ? $input['deleted'] : [];
        $since = isset($input['since']) && is_numeric($input['since']) ? (int)$input['since'] : 0;

        $out = updateUserLocked($token, function (&$user) use ($inSessions, $inDeleted, $since, $MAX_SESSIONS, $MAX_TOMBSTONES) {
            $log      = is_array($user['sessions'] ?? null) ? $user['sessions'] : [];
            $sessions = is_array($log['sessions'] ?? null) ? $log['sessions'] : [];
            $deleted  = is_array($log['deleted'] ?? null) ? $log['deleted'] : [];
            $seq      = (int)($log['seq'] ?? 0);

            $byId = [];
            foreach ($sessions as $s) {
                if (is_array($s) && isset($s['id']) && is_string($s['id'])) $byId[$s['id']] = $s;
            }
            $tombById = [];
            foreach ($deleted as $t) {
                if (is_array($t) && isset($t['id']) && is_string($t['id'])) $tombById[$t['id']] = $t;
            }

            // Tombstones first: a delete beats any copy of that session, so a
            // device that still holds it can't resurrect it on its next push.
            foreach ($inDeleted as $t) {
                if (!is_array($t) || !isset($t['id']) || !is_string($t['id'])) continue;
                $id = $t['id'];
                unset($byId[$id]);
                if (isset($tombById[$id])) continue;
                $seq++;
                $tombById[$id] = ['id' => $id, 'at' => (int)($t['at'] ?? 0), '_seq' => $seq];
            }

            foreach ($inSessions as $s) {
                if (!is_array($s) || !isset($s['id']) || !is_string($s['id'])) continue;
                $id = $s['id'];
                if (isset($tombById[$id])) continue;
                $mod = (int)($s['mod'] ?? 0);
                // Only a strictly newer edit replaces what's stored, so a
                // re-push of an unchanged record is a no-op and doesn't churn
                // _seq (which would re-send it to every other device).
                if (isset($byId[$id]) && (int)($byId[$id]['mod'] ?? 0) >= $mod) continue;
                $seq++;
                $s['_seq'] = $seq;
                $byId[$id] = $s;
            }

            // Backstops. Oldest workouts go first; oldest deletions are
            // forgotten once no device could still be holding that session.
            if (count($byId) > $MAX_SESSIONS) {
                uasort($byId, function ($a, $b) { return (int)($a['end'] ?? 0) <=> (int)($b['end'] ?? 0); });
                $byId = array_slice($byId, count($byId) - $MAX_SESSIONS, null, true);
            }
            if (count($tombById) > $MAX_TOMBSTONES) {
                uasort($tombById, function ($a, $b) { return (int)($a['_seq'] ?? 0) <=> (int)($b['_seq'] ?? 0); });
                $tombById = array_slice($tombById, count($tombById) - $MAX_TOMBSTONES, null, true);
            }

            $user['sessions'] = [
                'v'        => 1,
                'seq'      => $seq,
                'sessions' => array_values($byId),
                'deleted'  => array_values($tombById),
            ];

            $newer = function ($rows) use ($since) {
                $out = [];
                foreach ($rows as $r) {
                    if ((int)($r['_seq'] ?? 0) > $since) $out[] = $r;
                }
                return $out;
            };
            return [
                'sessions' => $newer(array_values($byId)),
                'deleted'  => $newer(array_values($tombById)),
                'seq'      => $seq,
            ];
        });

        if ($out === null) {
            respond(['error' => 'User not found'], 404);
        }
        respond(['ok' => true] + $out);
        break;

    // Logout (clear cookie)
    case 'logout':
        setcookie($COOKIE_NAME, '', [
            'expires' => time() - 86400,
            'path' => '/',
            'httponly' => true,
            'samesite' => 'Lax',
            'secure' => isSecure()
        ]);
        respond(['ok' => true]);
        break;

    default:
        respond(['error' => 'Unknown action'], 400);
}
