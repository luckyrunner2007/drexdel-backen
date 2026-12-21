# Drexdel TURN relay

Voice/video calls do not merely degrade without TURN — they **fail outright** for
peers behind symmetric NAT or a strict firewall. Such clients still gather STUN
reflexive and host candidates, but none of them are reachable, so the call simply
never connects. `src/config/env.ts` is already TURN-first and warns in dev when no
relay is configured; this directory is the missing server.

## 1. You need a public UDP address

A relay is only useful if peers can reach it. Pick one:

| Option | Public? | Notes |
|---|---|---|
| **VPS** (recommended) | yes | Cheapest reliable option. Open 3478/udp+tcp and 5349. |
| **Home router** | no | Only with manual UDP port-forwarding, and it still only serves your own network. |
| **Managed TURN** (Twilio, Metered, Cloudflare, Xirsys) | yes | No server to run; you get credentials and paste them below. |

> A TURN server on a LAN-only host does *not* help the peers that actually need
> it. Port-forwarding it also exposes an open relay to the internet unless you
> set credentials — which is why `lt-cred-mech` + `user=` is mandatory here.

## 2. Deploy

```bash
# on the host that owns the public address
cd turn
# 3a. credentials - the password must match EXPO_PUBLIC_TURN_CREDENTIAL
PW=$(openssl rand -base64 32)
sed -i "s#REPLACE_WITH_A_LONG_RANDOM_PASSWORD#$PW#" turnserver.conf
# 3b. the hostname/IP clients will dial
sed -i "s#REPLACE_WITH_TURN_HOSTNAME#turn.example.net#" turnserver.conf

docker compose up -d
docker compose logs -f coturn      # expect: "IPv4 and IPv6 listeners started"
```

Open the ports: `3478/udp`, `3478/tcp`, and `5349` once TLS is configured.

## 3. Point the app at it

In `drexdelnative/.env` (git-ignored):

```
EXPO_PUBLIC_TURN_URL=turn:turn.example.net:3478?transport=udp
EXPO_PUBLIC_TURN_USERNAME=drexdel
EXPO_PUBLIC_TURN_CREDENTIAL=<the password from step 3a>
```

Then **restart Metro** (`npx expo start --clear`). `EXPO_PUBLIC_*` values are
inlined into the JS bundle at bundle time, so a running Metro keeps serving the
old configuration until it is restarted.

Sanity check: with a relay configured the dev line
`[WebRTC] EXPO_PUBLIC_TURN_URL is not configured...` disappears, and
`HAS_TURN_RELAY` in `src/config/env.ts` becomes `true`. The contract itself is
pinned by `__tests__/envIceServers.test.ts` (TURN must sort first, credentials
must be attached, placeholders must be ignored).

**LAN-only testing:** from the Android emulator use `turn:10.0.2.2:3478` (the
emulator's route to your host); from a physical device on the same Wi-Fi use
`turn:<your-LAN-IP>:3478`.

## 4. Verify the relay actually relays

The config test proves the app *uses* the relay; it cannot prove the server
answers. Check the server itself:

```bash
docker exec drexdel-turn turnutils_uclient -u drexdel -w "$PW" -p 3478 -v <your-public-ip>
```

A relayed candidate (prefixed `relay`) in the output is the signal you want. The
only end-to-end proof is a real call between two devices on **different**
networks (e.g. mobile data vs Wi-Fi) — which is precisely the scenario STUN-only
cannot serve.

## 5. Credential hygiene

The TURN username/password are shipped **inside the app bundle**, so treat them as
public: long random value, restricted allocation, and rotate on a schedule (edit
`user=`, restart, update `.env`, rebuild). For per-user or short-lived
credentials at scale, switch coturn to `rest-api` against a small endpoint of
your own instead of a static `user=`.

## Troubleshooting

| Symptom | Cause |
|---|---|
| Calls work on Wi-Fi, fail on mobile data | No TURN, or the relay is unreachable from the internet |
| `HAS_TURN_RELAY` still false | Placeholder values (`replace_me`, `example.com`) are ignored by design, or Metro was not restarted |
| Relayed candidates advertise a private IP | NAT'd host: set `external-ip=PUBLIC/PRIVATE` |
| Peers behind strict firewalls still fail | Configure TLS on 5349 (`turns:`) and add that URL to `EXPO_PUBLIC_TURN_URL` |
