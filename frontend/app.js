// Global state
let currentSession = null;
let currentUser = null;
let hostToken = null;       // auth token for host-only jukebox actions (play, skip, checkout)
let ws = null;
let deckA = null;
let deckB = null;

// ============== NAVIGATION ==============

function showSection(sectionName) {
    // Hide all screens
    document.querySelectorAll('.screen').forEach(screen => {
        screen.classList.remove('active');
    });

    // Show selected section
    const section = document.getElementById(`${sectionName}-section`);
    if (section) {
        section.classList.add('active');

        // Show the home sub-screen of that section
        const subScreens = section.querySelectorAll('.sub-screen');
        subScreens.forEach(s => s.classList.remove('active'));

        const homeScreen = section.querySelector('.sub-screen');
        if (homeScreen) {
            homeScreen.classList.add('active');
        }
    }
}

function backToHome() {
    document.querySelectorAll('.screen').forEach(screen => {
        screen.classList.remove('active');
    });
    document.getElementById('main-home').classList.add('active');
}

function showJukeboxScreen(screenName) {
    const parent = document.getElementById('jukebox-section');
    parent.querySelectorAll('.sub-screen').forEach(screen => {
        screen.classList.remove('active');
    });
    document.getElementById(screenName).classList.add('active');
}

// ============== JUKEBOX ==============

const VIP_THRESHOLD = 10;
const REACTIONS = ['🔥', '❤️', '🙌', '💃', '🎉', '😴'];
let jukeboxJoinUrl = '';

// HTML-escape any user-supplied text before it goes into innerHTML
function esc(value) {
    return String(value ?? '').replace(/[&<>"']/g, c => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
}

function formatINR(amount) {
    return '₹' + Number(amount || 0).toFixed(amount % 1 ? 2 : 0);
}

function toast(message, type = 'info') {
    let stack = document.getElementById('toast-stack');
    if (!stack) {
        stack = document.createElement('div');
        stack.id = 'toast-stack';
        document.body.appendChild(stack);
    }
    const el = document.createElement('div');
    el.className = `jb-toast ${type}`;
    el.textContent = message;
    stack.appendChild(el);
    requestAnimationFrame(() => el.classList.add('show'));
    setTimeout(() => {
        el.classList.remove('show');
        setTimeout(() => el.remove(), 400);
    }, 3200);
}

async function api(url, options = {}) {
    const response = await fetch(url, {
        headers: { 'Content-Type': 'application/json' },
        ...options
    });
    let data = null;
    try { data = await response.json(); } catch (_) { /* empty body */ }
    if (!response.ok) {
        const detail = data && data.detail;
        throw new Error(typeof detail === 'string' ? detail : `Request failed (${response.status})`);
    }
    return data;
}

function setShareLink(joinUrl, qrBase64) {
    jukeboxJoinUrl = joinUrl || `${location.origin}/?join=${currentSession}`;
    document.getElementById('jukebox-qr').src = 'data:image/png;base64,' + qrBase64;
    const link = document.getElementById('jukebox-share-link');
    if (link) link.textContent = jukeboxJoinUrl;
}

async function copyJoinLink() {
    try {
        await navigator.clipboard.writeText(jukeboxJoinUrl);
        toast('Invite link copied — drop it in the group chat! 📲', 'success');
    } catch (_) {
        prompt('Copy this invite link:', jukeboxJoinUrl);
    }
}

function enterHostDashboard(partyName, sessionCode, joinUrl, qrBase64) {
    document.getElementById('host-jukebox-name').textContent = partyName;
    document.getElementById('jukebox-code-display').textContent = sessionCode;
    setShareLink(joinUrl, qrBase64);
    connectWebSocket(sessionCode);
    showJukeboxScreen('host-dashboard');
    refreshJukebox();
}

function enterGuestView(partyName, sessionCode) {
    document.getElementById('guest-jukebox-name').textContent = partyName;
    document.getElementById('guest-hello').textContent = `You're in, ${currentUser.name}! 🎉`;
    connectWebSocket(sessionCode);
    showJukeboxScreen('guest-jukebox');
    refreshJukebox();
}

async function createJukebox(event) {
    event.preventDefault();

    const partyName = document.getElementById('jukebox-name').value;
    const hostName = document.getElementById('host-name').value;
    const password = document.getElementById('jukebox-password').value;

    try {
        const data = await api('/api/sessions/create', {
            method: 'POST',
            body: JSON.stringify({ name: partyName, artist_id: hostName, password })
        });
        currentSession = data.session_id;
        currentUser = { name: hostName, role: 'host' };
        hostToken = data.host_token;
        enterHostDashboard(partyName, data.session_id, data.join_url, data.qr_code);
        toast('Party is live! Share the QR code to get guests in 🎶', 'success');
    } catch (error) {
        toast('Could not create jukebox: ' + error.message, 'error');
    }
}

async function joinJukebox(event) {
    event.preventDefault();

    const sessionCode = document.getElementById('jukebox-code').value.trim().toUpperCase();
    const guestName = document.getElementById('guest-name-jukebox').value.trim();
    const password = document.getElementById('jukebox-join-password').value;

    try {
        const session = await api(`/api/sessions/${sessionCode}/join`, {
            method: 'POST',
            body: JSON.stringify({ guest_name: guestName, password })
        });
        currentSession = sessionCode;
        currentUser = { name: guestName, role: 'guest' };
        localStorage.setItem('jukebobName', guestName);
        enterGuestView(session.name, sessionCode);
    } catch (error) {
        toast('Could not join: ' + error.message, 'error');
    }
}

// ---- WebSocket ----
// Only the most recent socket reconnects; sockets closed on purpose stay closed.
function openSocket(channelId) {
    if (ws) {
        ws._closedOnPurpose = true;
        ws.close();
    }
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = new WebSocket(`${protocol}//${window.location.host}/ws/${channelId}`);
    ws = socket;

    socket.onmessage = (event) => {
        let data;
        try { data = JSON.parse(event.data); } catch (_) { return; }
        handleWebSocketMessage(data);
    };
    socket.onclose = () => {
        if (!socket._closedOnPurpose && ws === socket) {
            setTimeout(() => { if (ws === socket) openSocket(channelId); }, 3000);
        }
    };
}

function closeSocket() {
    if (ws) {
        ws._closedOnPurpose = true;
        ws.close();
        ws = null;
    }
}

function connectWebSocket(sessionId) {
    openSocket(sessionId);
}

function handleWebSocketMessage(data) {
    switch (data.type) {
        case 'new_request':
        case 'request_skipped':
        case 'queue_update':
        case 'vote_update':
        case 'user_joined':
        case 'payment_processed':
            refreshJukebox();
            break;
        case 'request_completed':
            refreshJukebox();
            if (data.now_playing) {
                toast(`▶ Now playing: ${data.now_playing.song_name}`, 'info');
            }
            break;
        case 'tip_added':
            refreshJukebox();
            if (data.promoted_to_vip && data.song_name) {
                toast(`👑 ${data.booster} boosted "${data.song_name}" into the VIP lane!`, 'vip');
            } else if (data.booster && data.song_name) {
                toast(`⚡ ${data.booster} boosted "${data.song_name}"`, 'info');
            }
            break;
        case 'reaction':
            spawnReaction(data.emoji);
            updateHype(data.hype, data.counts);
            break;
    }
}

// ---- Requests ----

async function submitSongRequest(event) {
    event.preventDefault();

    const songName = document.getElementById('song-name').value;
    const songArtist = document.getElementById('song-artist').value;
    const tipAmount = parseFloat(document.getElementById('tip-amount').value) || 0;

    try {
        const result = await api('/api/requests/submit', {
            method: 'POST',
            body: JSON.stringify({
                song_name: songName,
                artist: songArtist,
                requester_name: currentUser.name,
                session_id: currentSession,
                tip_amount: tipAmount
            })
        });
        closeRequestForm();
        event.target.reset();
        updateTipPreview();
        if (result.merged) {
            toast(`"${songName}" was already queued — your vote${tipAmount > 0 ? ' and tip' : ''} were added to it 🔥`, 'success');
        } else {
            toast(tipAmount >= VIP_THRESHOLD ? '👑 Straight into the VIP lane!' : '🎵 Request added to the queue', 'success');
        }
        refreshJukebox();
    } catch (error) {
        toast('Could not submit request: ' + error.message, 'error');
    }
}

async function completeRequest(requestId) {
    try {
        await api(`/api/requests/${requestId}/complete?session_id=${encodeURIComponent(currentSession)}&host_token=${encodeURIComponent(hostToken || '')}`, { method: 'POST' });
        refreshJukebox();
    } catch (error) {
        toast('Could not play song: ' + error.message, 'error');
    }
}

async function skipRequest(requestId) {
    try {
        const result = await api(`/api/requests/${requestId}/skip?session_id=${encodeURIComponent(currentSession)}&host_token=${encodeURIComponent(hostToken || '')}`, { method: 'POST' });
        if (result.refunded > 0) toast(`Skipped — ${formatINR(result.refunded)} refunded to the guest`, 'info');
        refreshJukebox();
    } catch (error) {
        toast('Could not skip song: ' + error.message, 'error');
    }
}

async function voteForSong(requestId) {
    try {
        await api('/api/requests/vote', {
            method: 'POST',
            body: JSON.stringify({ session_id: currentSession, request_id: requestId, voter_name: currentUser.name })
        });
        toast('🔥 Vote counted!', 'success');
        refreshJukebox();
    } catch (error) {
        toast(error.message, 'error');
    }
}

function boostSong(requestId, songName, currentTip) {
    const needed = Math.max(0, VIP_THRESHOLD - currentTip);
    document.getElementById('boost-request-id').value = requestId;
    document.getElementById('boost-song-name').textContent = songName;
    document.getElementById('boost-hint').textContent = needed > 0
        ? `Add ${formatINR(needed)} or more to send it to the 👑 VIP lane.`
        : 'Already VIP — a bigger boost moves it further up the VIP lane.';
    document.getElementById('boost-amount').value = needed > 0 ? needed : 20;
    document.getElementById('boost-modal').classList.add('active');
}

function closeBoost() {
    document.getElementById('boost-modal').classList.remove('active');
}

function setBoostAmount(amount) {
    document.getElementById('boost-amount').value = amount;
}

async function submitBoost(event) {
    event.preventDefault();
    const requestId = document.getElementById('boost-request-id').value;
    const amount = parseFloat(document.getElementById('boost-amount').value) || 0;
    try {
        await api('/api/requests/boost', {
            method: 'POST',
            body: JSON.stringify({ session_id: currentSession, request_id: requestId, amount, booster_name: currentUser.name })
        });
        closeBoost();
        refreshJukebox();
    } catch (error) {
        toast('Boost failed: ' + error.message, 'error');
    }
}

// ---- Rendering ----

async function refreshJukebox() {
    if (!currentSession || !currentUser) return;
    const isHost = currentUser.role === 'host';
    try {
        const [requests, stats] = await Promise.all([
            api(`/api/requests/${currentSession}`),
            api(`/api/sessions/${currentSession}/stats`)
        ]);
        // Server returns the queue already in play order (VIP by tip, then crowd votes)
        const queued = requests.filter(r => r.status === 'queued');
        const played = requests.filter(r => r.status === 'completed').slice(0, 10);

        const prefix = isHost ? 'host' : 'guest';
        renderQueue(`${prefix}-queue`, queued, isHost);
        renderPlayed(`${prefix}-played`, played);
        renderNowPlaying(`${prefix}-now-playing`, stats, !isHost);
        renderLeaderboard(`${prefix}-leaderboard`, stats);

        if (isHost) {
            document.getElementById('queue-count').textContent = stats.queue_length;
            document.getElementById('played-count').textContent = stats.played_count;
            document.getElementById('guest-count').textContent = stats.guest_count;
            document.getElementById('host-tips').textContent = formatINR(stats.earnings_available);
            document.getElementById('host-escrow').textContent = stats.tips_in_escrow > 0
                ? `+ ${formatINR(stats.tips_in_escrow)} pending in queue` : 'Released when songs play';
        }
    } catch (error) {
        console.error('Error refreshing jukebox:', error);
    }
}

// Back-compat names used elsewhere
const loadHostRequests = refreshJukebox;
const loadGuestRequests = refreshJukebox;

function songCard(req, position, isHost, isVip) {
    const hasVoted = currentUser && req.voters && req.voters.includes(currentUser.name);
    const guestActions = `
        <div class="request-actions">
            <button class="vote-btn ${hasVoted ? 'voted' : ''}" ${hasVoted ? 'disabled' : ''}
                onclick="voteForSong('${esc(req.id)}')" title="Vote this song up">🔥 <span>${req.votes || 0}</span></button>
            <button class="boost-btn" onclick='boostSong(${JSON.stringify(req.id)}, ${esc(JSON.stringify(req.song_name))}, ${Number(req.tip_amount) || 0})' title="Add a tip to push it up">⚡ Boost</button>
        </div>`;
    const hostActions = `
        <div class="request-actions">
            <span class="vote-pill">🔥 ${req.votes || 0}</span>
            <button class="complete-btn" onclick="completeRequest('${esc(req.id)}')" title="Play now">▶</button>
            <button class="skip-btn" onclick="skipRequest('${esc(req.id)}')" title="Skip (refunds tips)">✕</button>
        </div>`;
    const tip = Number(req.tip_amount) || 0;
    return `
        <div class="request-card ${isVip ? 'vip-card' : 'regular-card'}">
            <div class="queue-pos">${position}</div>
            <div class="request-info">
                <h4>${esc(req.song_name)}</h4>
                <p>${esc(req.artist)} · <span class="requester">${esc(req.requester_name)}</span></p>
                ${tip > 0 ? `<p class="tip-amount ${isVip ? 'vip-tip' : ''}">${isVip ? '👑' : '💰'} ${formatINR(tip)}</p>` : ''}
            </div>
            ${isHost ? hostActions : guestActions}
        </div>`;
}

function renderQueue(containerId, requests, isHost) {
    const container = document.getElementById(containerId);
    if (!container) return;

    if (requests.length === 0) {
        container.innerHTML = `<div class="empty-state">🎧<p>The queue is empty.<br>${isHost ? 'Share the QR code to get requests rolling.' : 'Be the first to request a banger!'}</p></div>`;
        return;
    }

    const vipSongs = requests.filter(r => r.tip_amount >= VIP_THRESHOLD);
    const regularSongs = requests.filter(r => r.tip_amount < VIP_THRESHOLD);
    let html = '';

    if (vipSongs.length > 0) {
        html += `<div class="queue-section-header vip-header">
            <h3>👑 VIP Lane</h3><p class="vip-note">Tips of ${formatINR(VIP_THRESHOLD)}+ · highest tip plays first</p></div>`;
        html += vipSongs.map((r, i) => songCard(r, i + 1, isHost, true)).join('');
    }
    if (regularSongs.length > 0) {
        html += `<div class="queue-section-header regular-header">
            <h3>🔥 Crowd Lane</h3><p class="regular-note">Most-voted plays first · tip ${formatINR(VIP_THRESHOLD)}+ to go VIP</p></div>`;
        html += regularSongs.map((r, i) => songCard(r, vipSongs.length + i + 1, isHost, false)).join('');
    }
    container.innerHTML = html;
}

function renderPlayed(containerId, requests) {
    const container = document.getElementById(containerId);
    if (!container) return;

    if (requests.length === 0) {
        container.innerHTML = '<div class="empty-state small"><p>No songs played yet</p></div>';
        return;
    }
    container.innerHTML = requests.map(req => `
        <div class="request-card played-card">
            <div class="request-info">
                <h4>${esc(req.song_name)}</h4>
                <p>${esc(req.artist)} · ${esc(req.requester_name)}</p>
            </div>
        </div>`).join('');
}

function renderNowPlaying(containerId, stats, canReact) {
    const container = document.getElementById(containerId);
    if (!container) return;
    const np = stats.now_playing;

    if (!np) {
        container.innerHTML = `
            <div class="now-playing idle">
                <div class="np-disc"></div>
                <div class="np-meta">
                    <span class="np-label">Now Playing</span>
                    <h3>Waiting for the first drop…</h3>
                    <p>${canReact ? 'Request a song to get things started' : 'Hit ▶ on a song in the queue to start the party'}</p>
                </div>
            </div>`;
        return;
    }

    container.innerHTML = `
        <div class="now-playing">
            <div class="np-disc spinning"></div>
            <div class="np-meta">
                <span class="np-label"><span class="live-dot"></span> Now Playing</span>
                <h3>${esc(np.song_name)}</h3>
                <p>${esc(np.artist)} · requested by ${esc(np.requester_name)}</p>
                <div class="eq-bars"><i></i><i></i><i></i><i></i><i></i></div>
            </div>
            <div class="hype">
                <div class="hype-label">Hype <strong class="hype-value">${Math.round(stats.hype)}</strong></div>
                <div class="hype-track"><div class="hype-fill" style="width:${stats.hype}%"></div></div>
                <div class="reaction-bar">
                    ${REACTIONS.map(e => `
                        <button class="reaction-btn" ${canReact ? `onclick="sendReaction('${e}')"` : 'disabled'}>
                            ${e}<span class="reaction-count" data-emoji="${e}">${(stats.reaction_counts || {})[e] || ''}</span>
                        </button>`).join('')}
                </div>
            </div>
        </div>`;
}

function renderLeaderboard(containerId, stats) {
    const container = document.getElementById(containerId);
    if (!container) return;
    const medals = ['🥇', '🥈', '🥉', '4', '5'];
    const tippers = stats.top_tippers.length
        ? stats.top_tippers.map((t, i) => `<li><span class="rank">${medals[i]}</span><span class="who">${esc(t.name)}</span><span class="val">${formatINR(t.amount)}</span></li>`).join('')
        : '<li class="muted">No tips yet — be the legend 👑</li>';
    const requesters = stats.top_requesters.length
        ? stats.top_requesters.map((t, i) => `<li><span class="rank">${medals[i]}</span><span class="who">${esc(t.name)}</span><span class="val">${t.count} 🎵</span></li>`).join('')
        : '<li class="muted">No requests yet</li>';
    container.innerHTML = `
        <div class="lb-col"><h4>💸 Top Tippers</h4><ol>${tippers}</ol></div>
        <div class="lb-col"><h4>🎤 Top Requesters</h4><ol>${requesters}</ol></div>`;
}

// ---- Live reactions / hype ----

let lastReactionAt = 0;
async function sendReaction(emoji) {
    const now = Date.now();
    if (now - lastReactionAt < 400) return; // light client-side rate limit
    lastReactionAt = now;
    try {
        await api(`/api/sessions/${currentSession}/react`, {
            method: 'POST',
            body: JSON.stringify({ emoji, name: currentUser.name })
        });
    } catch (error) {
        toast(error.message, 'error');
    }
}

function spawnReaction(emoji) {
    const el = document.createElement('div');
    el.className = 'reaction-float';
    el.textContent = emoji;
    el.style.left = `${10 + Math.random() * 80}%`;
    el.style.setProperty('--drift', `${(Math.random() - 0.5) * 120}px`);
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 2600);
}

function updateHype(hype, counts) {
    document.querySelectorAll('.hype-fill').forEach(f => { f.style.width = `${hype}%`; });
    document.querySelectorAll('.hype-value').forEach(v => { v.textContent = Math.round(hype); });
    if (counts) {
        document.querySelectorAll('.reaction-count').forEach(c => {
            c.textContent = counts[c.dataset.emoji] || '';
        });
    }
}

// ---- Request modal ----

function showRequestForm() {
    document.getElementById('request-modal').classList.add('active');
    updateTipPreview();
}

function closeRequestForm() {
    document.getElementById('request-modal').classList.remove('active');
}

function setTip(amount) {
    document.getElementById('tip-amount').value = amount || '';
    updateTipPreview();
}

function updateTipPreview() {
    const el = document.getElementById('tip-lane-preview');
    if (!el) return;
    const tip = parseFloat(document.getElementById('tip-amount').value) || 0;
    el.className = 'tip-lane-preview ' + (tip >= VIP_THRESHOLD ? 'vip' : 'crowd');
    el.textContent = tip >= VIP_THRESHOLD
        ? `👑 VIP lane — jumps ahead of the crowd`
        : tip > 0
            ? `🔥 Crowd lane — add ${formatINR(VIP_THRESHOLD - tip)} more for VIP`
            : '🔥 Crowd lane — votes decide the order';
}

// ---- Checkout ----

async function showCheckout() {
    document.getElementById('checkout-modal').classList.add('active');
    const info = document.getElementById('checkout-info');
    info.innerHTML = '<div class="loader"></div>';

    let stats;
    try {
        stats = await api(`/api/sessions/${currentSession}/stats`);
    } catch (error) {
        info.innerHTML = `<p class="error-message">${esc(error.message)}</p>`;
        return;
    }
    const total = stats.earnings_available;
    const appFee = total * 0.05;
    const net = total - appFee;

    info.innerHTML = `
        <div class="checkout-breakdown">
            <div><span>Tips released</span><strong>${formatINR(total)}</strong></div>
            <div><span>Platform fee (5%)</span><strong>− ${formatINR(appFee)}</strong></div>
            <div class="total"><span>You receive</span><strong>${formatINR(net)}</strong></div>
            ${stats.tips_in_escrow > 0 ? `<p class="muted">${formatINR(stats.tips_in_escrow)} more is held for songs still in the queue.</p>` : ''}
        </div>
        ${total > 0 ? `
        <div class="payment-methods">
            <button class="btn btn-primary" onclick="processPayment('upi')">UPI</button>
            <button class="btn btn-secondary" onclick="processPayment('gpay')">Google Pay</button>
        </div>` : '<p class="muted">Play some tipped songs to unlock a payout.</p>'}
        <div id="payment-status" style="display: none;">
            <div class="loader"></div>
            <p>Processing payment…</p>
        </div>
        <div id="payment-result" style="display: none;"></div>`;
}

function closeCheckout() {
    document.getElementById('checkout-modal').classList.remove('active');
}

async function processPayment(method) {
    const statusDiv = document.getElementById('payment-status');
    const resultDiv = document.getElementById('payment-result');

    statusDiv.style.display = 'block';
    resultDiv.style.display = 'none';

    try {
        const result = await api('/api/checkout/process', {
            method: 'POST',
            body: JSON.stringify({
                session_id: currentSession,
                payment_method: method,
                upi_id: method === 'upi' ? 'artist@upi' : null,
                host_token: hostToken || ''
            })
        });

        statusDiv.style.display = 'none';
        resultDiv.style.display = 'block';

        if (result.success) {
            resultDiv.innerHTML = `
                <div class="success-message">
                    <div class="success-burst">✅</div>
                    <h3>Payout sent!</h3>
                    <p>Transaction <strong>${esc(result.transaction_id)}</strong></p>
                    <p>You received ${formatINR(result.net_amount)} (fee ${formatINR(result.app_fee)})</p>
                    <button class="btn btn-primary" onclick="closeCheckout()">Done</button>
                </div>`;
            refreshJukebox();
        } else {
            resultDiv.innerHTML = `
                <div class="error-message">
                    <p>${esc(result.message || 'Payment failed. Please try again.')}</p>
                    <button class="btn btn-secondary" onclick="closeCheckout()">Close</button>
                </div>`;
        }
    } catch (error) {
        statusDiv.style.display = 'none';
        resultDiv.style.display = 'block';
        resultDiv.innerHTML = `
            <div class="error-message">
                <p>${esc(error.message)}</p>
                <button class="btn btn-secondary" onclick="closeCheckout()">Close</button>
            </div>`;
    }
}

function endJukebox() {
    if (confirm('Leave the host dashboard? The party keeps running — resume any time with the code and password.')) {
        closeSocket();
        currentSession = null;
        currentUser = null;
        hostToken = null;
        showJukeboxScreen('jukebox-home');
    }
}

function leaveJukebox() {
    closeSocket();
    currentSession = null;
    currentUser = null;
    hostToken = null;
    showJukeboxScreen('jukebox-home');
}

// Resume Jukebox Session
async function resumeJukebox(event) {
    event.preventDefault();

    const sessionCode = document.getElementById('resume-jukebox-code').value.trim().toUpperCase();
    const password = document.getElementById('resume-jukebox-password').value;

    try {
        const data = await api(`/api/sessions/${sessionCode}/resume`, {
            method: 'POST',
            body: JSON.stringify({ password })
        });
        currentSession = sessionCode;
        currentUser = data.user_role;
        hostToken = data.host_token || null;

        if (data.user_role.role === 'host') {
            enterHostDashboard(data.session.name, sessionCode, data.join_url, data.qr_code);
        } else {
            enterGuestView(data.session.name, sessionCode);
        }
    } catch (error) {
        toast('Could not resume: ' + error.message, 'error');
    }
}

// Deep link: /?join=CODE opens the join form pre-filled (used by the party QR code)
function handleJoinDeepLink() {
    const code = new URLSearchParams(location.search).get('join');
    if (!code) return;
    showSection('jukebox');
    showJukeboxScreen('join-jukebox');
    document.getElementById('jukebox-code').value = code.toUpperCase();
    const savedName = localStorage.getItem('jukebobName');
    if (savedName) document.getElementById('guest-name-jukebox').value = savedName;
    document.getElementById(savedName ? 'jukebox-join-password' : 'guest-name-jukebox').focus();
}
document.addEventListener('DOMContentLoaded', handleJoinDeepLink);

// Safety net: re-sync every 15s while in a party (recovers from a missed WebSocket
// event or failed fetch, and lets the hype meter visibly cool down)
setInterval(() => {
    const inParty = document.getElementById('host-dashboard')?.classList.contains('active')
        || document.getElementById('guest-jukebox')?.classList.contains('active');
    if (inParty && !document.hidden) refreshJukebox();
}, 15000);

// ============== ENHANCED AI DJ ==============

// Audio context and state
let audioContext = null;
let analyserA = null;
let analyserB = null;
let sourceA = null;
let sourceB = null;
let playlist = [];
let autoplayEnabled = false;
let isMixing = false;
let activeEffects = { lowpass: false, echo: false };

// Initialize Audio Context (call on first user interaction)
function initAudioContext() {
    if (!audioContext) {
        audioContext = new (window.AudioContext || window.webkitAudioContext)();
    }
    return audioContext;
}

// Enhanced Track Loading with Waveform Generation
async function loadTrack(deck, input) {
    const file = input.files[0];
    if (!file) return;

    const url = URL.createObjectURL(file);
    const player = document.getElementById(`deck-${deck}-player`);
    const nameEl = document.querySelector(`#deck-${deck}-info .track-name`);
    const waveformContainer = document.getElementById(`waveform-${deck}`);

    // Update UI
    nameEl.textContent = file.name.replace(/\.[^/.]+$/, ""); // Remove extension
    waveformContainer.innerHTML = '<div class="waveform-placeholder">Loading waveform...</div>';

    // Set player source
    player.src = url;
    player.load();

    // Store deck information
    if (deck === 'a') {
        deckA = { file, url, name: file.name };
    } else {
        deckB = { file, url, name: file.name };
    }

    // Setup time update listener
    player.ontimeupdate = () => updateTimeDisplay(deck);
    player.onended = () => handleTrackEnd(deck);

    // Generate waveform
    try {
        await generateWaveform(file, deck);
        showDJToast(`Track loaded on Deck ${deck.toUpperCase()}`, 'success');
    } catch (error) {
        console.error('Error generating waveform:', error);
        waveformContainer.innerHTML = '<div class="waveform-placeholder">Ready to play</div>';
    }
}

// Generate Waveform using Web Audio API
async function generateWaveform(file, deck) {
    const ctx = initAudioContext();
    const arrayBuffer = await file.arrayBuffer();
    const audioBuffer = await ctx.decodeAudioData(arrayBuffer);

    const rawData = audioBuffer.getChannelData(0);
    const samples = 150; // Number of bars
    const blockSize = Math.floor(rawData.length / samples);
    const waveformData = [];

    for (let i = 0; i < samples; i++) {
        let sum = 0;
        for (let j = 0; j < blockSize; j++) {
            sum += Math.abs(rawData[i * blockSize + j]);
        }
        waveformData.push(sum / blockSize);
    }

    renderWaveform(waveformData, deck);

    // Estimate BPM
    const bpm = estimateBPM(audioBuffer);
    document.getElementById(`bpm-${deck}`).textContent = `${bpm} BPM`;
}

// Render Waveform to Canvas
function renderWaveform(data, deck) {
    const container = document.getElementById(`waveform-${deck}`);
    container.innerHTML = '';

    const canvas = document.createElement('canvas');
    canvas.width = container.offsetWidth || 300;
    canvas.height = 80;
    container.appendChild(canvas);

    const ctx = canvas.getContext('2d');
    const max = Math.max(...data);
    const barWidth = canvas.width / data.length;
    const color = deck === 'a' ? '#8b5cf6' : '#ff3d8b';

    // Draw waveform bars
    data.forEach((val, i) => {
        const height = (val / max) * canvas.height * 0.85;
        const gradient = ctx.createLinearGradient(0, (canvas.height - height) / 2, 0, (canvas.height + height) / 2);
        gradient.addColorStop(0, color);
        gradient.addColorStop(0.5, deck === 'a' ? '#c4b5fd' : '#ffb020');
        gradient.addColorStop(1, color);

        ctx.fillStyle = gradient;
        ctx.fillRect(i * barWidth, (canvas.height - height) / 2, barWidth - 1, height);
    });

    // Store canvas for playhead updates
    if (deck === 'a') {
        deckA.canvas = canvas;
        deckA.waveformData = data;
    } else {
        deckB.canvas = canvas;
        deckB.waveformData = data;
    }
}

// Simplified BPM Estimation
function estimateBPM(audioBuffer) {
    const data = audioBuffer.getChannelData(0);
    const sampleRate = audioBuffer.sampleRate;

    // Find peaks in the audio
    let peaks = 0;
    let threshold = 0.7;
    let lastPeak = 0;
    const minPeakDistance = sampleRate * 0.25; // 250ms minimum between peaks

    for (let i = 0; i < data.length; i += 500) {
        if (Math.abs(data[i]) > threshold && i - lastPeak > minPeakDistance) {
            peaks++;
            lastPeak = i;
        }
    }

    const durationSec = audioBuffer.duration;
    let bpm = Math.round((peaks / durationSec) * 60);

    // Clamp to reasonable range and round to common BPM values
    bpm = Math.max(70, Math.min(180, bpm || 120));
    return bpm;
}

// Update Time Display
function updateTimeDisplay(deck) {
    const player = document.getElementById(`deck-${deck}-player`);
    const timeEl = document.querySelector(`#deck-${deck}-info .track-time`);
    const progressEl = document.getElementById(`progress-${deck}`);

    const current = formatTime(player.currentTime);
    const total = formatTime(player.duration || 0);

    timeEl.textContent = `${current} / ${total}`;

    // Update progress bar
    if (player.duration) {
        const progress = (player.currentTime / player.duration) * 100;
        progressEl.style.width = `${progress}%`;
    }

    // Update VU meter (simulated based on volume and playback)
    updateVUMeter(deck, player);
}

function formatTime(seconds) {
    if (isNaN(seconds)) return '0:00';
    const mins = Math.floor(seconds / 60);
    const secs = Math.floor(seconds % 60);
    return `${mins}:${secs.toString().padStart(2, '0')}`;
}

// Toggle Play/Pause
function togglePlay(deck) {
    const player = document.getElementById(`deck-${deck}-player`);
    const btn = document.getElementById(`play-${deck}`);

    if (!player.src) {
        showDJToast(`Load a track on Deck ${deck.toUpperCase()} first`, 'warning');
        return;
    }

    if (player.paused) {
        initAudioContext(); // Ensure audio context is running
        player.play();
        btn.textContent = '⏸';
        btn.classList.add('playing');
    } else {
        player.pause();
        btn.textContent = '▶';
        btn.classList.remove('playing');
    }
}

// Set Volume
function setVolume(deck, value) {
    const player = document.getElementById(`deck-${deck}-player`);
    player.volume = value / 100;
}

// Manual Crossfader
function manualCrossfade(value) {
    const playerA = document.getElementById('deck-a-player');
    const playerB = document.getElementById('deck-b-player');

    // Value 0 = full A, Value 100 = full B
    playerA.volume = (100 - value) / 100;
    playerB.volume = value / 100;
}

// Update Fade Time Display
function updateFadeTime(value) {
    document.getElementById('fade-time').textContent = value;
}

// Set Mix Preset
function setMixPreset(btn, duration) {
    // Update active state
    document.querySelectorAll('.preset-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');

    // Update fade duration slider
    document.getElementById('fade-duration').value = duration;
    document.getElementById('fade-time').textContent = duration;
}

// Enhanced AI Auto Mix with exponential crossfade
function aiAutoMix() {
    const playerA = document.getElementById('deck-a-player');
    const playerB = document.getElementById('deck-b-player');

    if (!deckA || !deckB) {
        showDJToast('Load tracks on both decks first!', 'warning');
        return;
    }

    if (isMixing) {
        showDJToast('Mix already in progress...', 'info');
        return;
    }

    const fadeDuration = parseInt(document.getElementById('fade-duration').value) * 1000;

    // Start deck A if not playing
    if (playerA.paused && !playerB.paused) {
        // If B is playing, mix from B to A
        performMix(playerB, playerA, 'b', 'a', fadeDuration);
    } else if (playerB.paused && !playerA.paused) {
        // If A is playing, mix from A to B
        performMix(playerA, playerB, 'a', 'b', fadeDuration);
    } else if (playerA.paused && playerB.paused) {
        // Neither playing - start A first, then mix to B
        initAudioContext();
        playerA.volume = 1;
        playerB.volume = 0;
        playerA.play();
        document.getElementById('play-a').textContent = '⏸';
        document.getElementById('play-a').classList.add('playing');
        document.getElementById('crossfader').value = 0;

        showDJToast('🎵 Starting Deck A, mix will begin in 3 seconds...', 'info');

        setTimeout(() => {
            performMix(playerA, playerB, 'a', 'b', fadeDuration);
        }, 3000);
    } else {
        // Both playing - mix from A to B
        performMix(playerA, playerB, 'a', 'b', fadeDuration);
    }
}

// Perform the actual mix transition
function performMix(fromPlayer, toPlayer, fromDeck, toDeck, duration) {
    isMixing = true;
    const automixBtn = document.getElementById('automix-btn');
    automixBtn.classList.add('mixing');
    automixBtn.textContent = '🔄 MIXING...';

    showDJToast(`🤖 AI mixing from Deck ${fromDeck.toUpperCase()} to ${toDeck.toUpperCase()}...`, 'info');

    // Start the target deck at 0 volume
    toPlayer.volume = 0;
    if (toPlayer.paused) {
        toPlayer.play();
        document.getElementById(`play-${toDeck}`).textContent = '⏸';
        document.getElementById(`play-${toDeck}`).classList.add('playing');
    }

    const steps = 60; // Smooth animation
    const interval = duration / steps;
    let step = 0;

    const fadeInterval = setInterval(() => {
        step++;
        const progress = step / steps;

        // Exponential curve for natural-sounding crossfade
        const fadeOut = Math.cos(progress * Math.PI / 2);
        const fadeIn = Math.sin(progress * Math.PI / 2);

        fromPlayer.volume = Math.max(0, fadeOut);
        toPlayer.volume = Math.min(1, fadeIn);

        // Update crossfader visual
        const crossfaderValue = fromDeck === 'a' ? progress * 100 : (1 - progress) * 100;
        document.getElementById('crossfader').value = crossfaderValue;

        // Update VU meters
        updateVUMeter(fromDeck, fromPlayer);
        updateVUMeter(toDeck, toPlayer);

        if (step >= steps) {
            clearInterval(fadeInterval);
            fromPlayer.pause();
            document.getElementById(`play-${fromDeck}`).textContent = '▶';
            document.getElementById(`play-${fromDeck}`).classList.remove('playing');

            isMixing = false;
            automixBtn.classList.remove('mixing');
            automixBtn.textContent = '🤖 AI AUTO MIX';

            showDJToast('✨ Mix complete!', 'success');
        }
    }, interval);
}

// Update VU Meter
function updateVUMeter(deck, player) {
    const vuFill = document.querySelector(`#vu-${deck} .vu-fill`);
    if (!vuFill) return;

    // Simulate VU based on volume and whether playing
    let level = 0;
    if (!player.paused) {
        level = player.volume * (70 + Math.random() * 30); // 70-100% when playing
    }
    vuFill.style.height = `${level}%`;
}

// Handle Track End
function handleTrackEnd(deck) {
    const btn = document.getElementById(`play-${deck}`);
    btn.textContent = '▶';
    btn.classList.remove('playing');

    document.getElementById(`progress-${deck}`).style.width = '0%';

    // Auto-play next track if enabled
    if (autoplayEnabled && playlist.length > 0) {
        loadNextFromPlaylist(deck);
    }
}

// Toggle Effects
function toggleEffect(effectType) {
    const btn = document.getElementById(`effect-${effectType}`);
    activeEffects[effectType] = !activeEffects[effectType];

    if (activeEffects[effectType]) {
        btn.classList.add('active');
        showDJToast(`${effectType === 'lowpass' ? 'Low Pass Filter' : 'Echo'} enabled`, 'info');
    } else {
        btn.classList.remove('active');
        showDJToast(`${effectType === 'lowpass' ? 'Low Pass Filter' : 'Echo'} disabled`, 'info');
    }
}

// Playlist Queue Management
function addToQueue(input) {
    const files = input.files;
    if (!files.length) return;

    for (let file of files) {
        const url = URL.createObjectURL(file);
        playlist.push({
            name: file.name.replace(/\.[^/.]+$/, ""),
            file: file,
            url: url
        });
    }

    renderPlaylist();
    showDJToast(`Added ${files.length} track(s) to queue`, 'success');
    input.value = ''; // Reset input
}

function renderPlaylist() {
    const container = document.getElementById('playlist-items');

    if (playlist.length === 0) {
        container.innerHTML = '<div class="playlist-empty">No tracks in queue. Add tracks to enable continuous play!</div>';
        return;
    }

    container.innerHTML = playlist.map((track, index) => `
        <div class="playlist-item" data-index="${index}">
            <span class="track-number">${index + 1}</span>
            <span class="track-title">${esc(track.name)}</span>
            <button class="remove-btn" onclick="removeFromPlaylist(${index})">✕</button>
        </div>
    `).join('');
}

function removeFromPlaylist(index) {
    playlist.splice(index, 1);
    renderPlaylist();
}

function clearPlaylist() {
    playlist = [];
    renderPlaylist();
    showDJToast('Playlist cleared', 'info');
}

function toggleAutoplay() {
    autoplayEnabled = document.getElementById('autoplay-toggle').checked;
    showDJToast(autoplayEnabled ? 'Auto-play enabled' : 'Auto-play disabled', 'info');
}

function loadNextFromPlaylist(deck) {
    if (playlist.length === 0) return;

    const nextTrack = playlist.shift();
    renderPlaylist();

    // Create a fake file input event
    const player = document.getElementById(`deck-${deck}-player`);
    const nameEl = document.querySelector(`#deck-${deck}-info .track-name`);

    player.src = nextTrack.url;
    player.load();
    nameEl.textContent = nextTrack.name;

    if (deck === 'a') {
        deckA = { file: nextTrack.file, url: nextTrack.url, name: nextTrack.name };
    } else {
        deckB = { file: nextTrack.file, url: nextTrack.url, name: nextTrack.name };
    }

    // Auto-play
    setTimeout(() => {
        player.play();
        document.getElementById(`play-${deck}`).textContent = '⏸';
        document.getElementById(`play-${deck}`).classList.add('playing');
    }, 500);

    showDJToast(`Now playing: ${nextTrack.name}`, 'info');
}

// Toast Notifications
function showDJToast(message, type = 'info') {
    // Remove existing toasts
    document.querySelectorAll('.dj-toast').forEach(t => t.remove());

    const toast = document.createElement('div');
    toast.className = `dj-toast ${type}`;
    toast.textContent = message;
    document.body.appendChild(toast);

    // Trigger animation
    setTimeout(() => toast.classList.add('show'), 10);

    // Auto-hide
    setTimeout(() => {
        toast.classList.remove('show');
        setTimeout(() => toast.remove(), 300);
    }, 3000);
}

// ============== WTPT (Where's the Party Tonight) ==============

let wtptEvents = [];
let wtptCurrentCategory = 'all';
let wtptBookings = [];

// Load events when WTPT section is shown
function showSection_original(sectionName) {
    // This function is called from the existing showSection
    if (sectionName === 'wtpt') {
        loadWTPTEvents();
    }
}

// Enhance the existing showSection function
const originalShowSection = window.showSection;
window.showSection = function (sectionName) {
    // Hide all screens
    document.querySelectorAll('.screen').forEach(screen => {
        screen.classList.remove('active');
    });

    // Show selected section
    const section = document.getElementById(`${sectionName}-section`);
    if (section) {
        section.classList.add('active');

        // Show the home sub-screen of that section
        const subScreens = section.querySelectorAll('.sub-screen');
        subScreens.forEach(s => s.classList.remove('active'));

        const homeScreen = section.querySelector('.sub-screen');
        if (homeScreen) {
            homeScreen.classList.add('active');
        }

        // Load WTPT events when section is shown
        if (sectionName === 'wtpt') {
            loadWTPTEvents();
        }
    }
};

async function loadWTPTEvents() {
    const city = document.getElementById('wtpt-city').value;
    const grid = document.getElementById('wtpt-events-grid');

    // Show loading
    grid.innerHTML = `
        <div class="loading-events">
            <div class="spinner"></div>
            <p>Finding parties in ${city.charAt(0).toUpperCase() + city.slice(1)}...</p>
        </div>
    `;

    try {
        // Fetch from admin-approved events (no more web scraping)
        const response = await fetch(`/api/wtpt/approved-events?city=${city}`);
        const data = await response.json();

        wtptEvents = data.events || [];

        // Filter by category if needed
        if (wtptCurrentCategory && wtptCurrentCategory !== 'all') {
            wtptEvents = wtptEvents.filter(e => e.category === wtptCurrentCategory);
        }

        renderWTPTEvents();
    } catch (error) {
        console.error('Failed to load events:', error);
        grid.innerHTML = `
            <div class="loading-events">
                <p>😕 No events available right now.</p>
                <p style="color: #888; font-size: 0.9rem; margin-top: 10px;">Events are managed by admin.</p>
            </div>
        `;
    }
}

function getMockEvents() {
    const city = document.getElementById('wtpt-city').value;
    const cityTitled = city.charAt(0).toUpperCase() + city.slice(1);

    // City-specific venues
    const cityVenues = {
        mumbai: {
            club: "Tryst, Lower Parel",
            bar: "Blues Bar, Bandra",
            liveVenue: "Hard Rock Cafe, Worli",
            arena: "Mahalaxmi Racecourse"
        },
        delhi: {
            club: "Kitty Su, The Lalit",
            bar: "Piano Man Jazz Club, Safdarjung",
            liveVenue: "Hard Rock Cafe, Saket",
            arena: "JLN Stadium"
        },
        bangalore: {
            club: "Loft 38, Indiranagar",
            bar: "The Humming Tree, Indiranagar",
            liveVenue: "Hard Rock Cafe, MG Road",
            arena: "Palace Grounds"
        },
        pune: {
            club: "High Spirits, Koregaon Park",
            bar: "Effingut Brewerkz, KP",
            liveVenue: "Hard Rock Cafe, Camp",
            arena: "FC Road"
        },
        goa: {
            club: "Club Cubana, Arpora",
            bar: "Cape Town Cafe, Candolim",
            liveVenue: "LPK Waterfront, Nerul",
            arena: "Vagator Beach"
        },
        hyderabad: {
            club: "Prism Club, Jubilee Hills",
            bar: "Heart Cup Coffee, Kondapur",
            liveVenue: "Hard Rock Cafe, GVK One",
            arena: "Hitex Ground"
        },
        chennai: {
            club: "10 Downing Street, Nungambakkam",
            bar: "The Flying Elephant, Park Hyatt",
            liveVenue: "Dublin, Taramani",
            arena: "YMCA Grounds"
        },
        kolkata: {
            club: "Nocturne, Park Street",
            bar: "Someplace Else, Park Hotel",
            liveVenue: "Hard Rock Cafe, Park Street",
            arena: "Nicco Park"
        }
    };

    const venues = cityVenues[city] || cityVenues.mumbai;

    return [
        {
            id: `mock_001_${city}`,
            title: "Saturday Sundowner - DJ Night",
            category: "dj_night",
            platform: "bookmyshow",
            platform_name: "BookMyShow",
            booking_url: `https://in.bookmyshow.com/explore/music-events-${city === 'delhi' ? 'ncr' : (city === 'bangalore' ? 'bengaluru' : city)}?q=dj+night`,
            venue: venues.club,
            city: cityTitled,
            date: "Dec 28, 2024",
            price: "₹1,500 onwards",
            image: "",
            availability: "Available"
        },
        {
            id: `mock_002_${city}`,
            title: "Karaoke Tuesdays",
            category: "karaoke",
            platform: "district",
            platform_name: "District",
            booking_url: `https://www.district.in/events/?city=${city}&category=music`,
            venue: venues.bar,
            city: cityTitled,
            date: "Every Tuesday",
            price: "₹500 cover",
            image: "",
            availability: "Available"
        },
        {
            id: `mock_003_${city}`,
            title: "Friday Live Music - Acoustic Night",
            category: "live_show",
            platform: "district",
            platform_name: "District",
            booking_url: `https://www.district.in/events/?city=${city}&category=music`,
            venue: venues.liveVenue,
            city: cityTitled,
            date: "Dec 27, 2024",
            price: "₹2,000 onwards",
            image: "",
            availability: "Fast Filling"
        },
        {
            id: `mock_004_${city}`,
            title: "NYE 2025 - Massive Concert",
            category: "concert",
            platform: "bookmyshow",
            platform_name: "BookMyShow",
            booking_url: `https://in.bookmyshow.com/explore/music-events-${city === 'delhi' ? 'ncr' : (city === 'bangalore' ? 'bengaluru' : city)}?q=new+year`,
            venue: venues.arena,
            city: cityTitled,
            date: "Dec 31, 2024",
            price: "₹5,000 onwards",
            image: "",
            availability: "Few Left"
        }
    ];
}

function filterWTPTCategory(category) {
    wtptCurrentCategory = category;

    // Update tab active state
    document.querySelectorAll('.category-tab').forEach(tab => {
        tab.classList.remove('active');
    });
    event.target.classList.add('active');

    // Reload events with new category
    loadWTPTEvents();
}

function renderWTPTEvents() {
    const grid = document.getElementById('wtpt-events-grid');
    const city = document.getElementById('wtpt-city').value;

    if (!wtptEvents || wtptEvents.length === 0) {
        const categoryName = wtptCurrentCategory === 'all' ? 'events' : wtptCurrentCategory.replace('_', ' ');
        grid.innerHTML = `
            <div class="loading-events">
                <p>🎵 No ${categoryName} found in ${city.charAt(0).toUpperCase() + city.slice(1)}.</p>
                <p style="color: #888; font-size: 0.9rem; margin-top: 10px;">Events are added by admin.</p>
            </div>
        `;
        return;
    }

    const categoryIcons = {
        'dj_night': '🎧',
        'karaoke': '🎤',
        'live_show': '🎸',
        'concert': '🎵',
        'exclusive': '⭐'
    };

    const categoryNames = {
        'dj_night': 'DJ Night',
        'karaoke': 'Karaoke',
        'live_show': 'Live Show',
        'concert': 'Concert',
        'exclusive': 'JukeBob Xclusive'
    };

    // Map admin tags to display
    const tagDisplay = {
        'available': { text: 'Available', class: 'available' },
        'filling_soon': { text: 'Filling Fast', class: 'fast-filling' },
        'sold_out': { text: 'Sold Out', class: 'sold-out' }
    };

    grid.innerHTML = wtptEvents.map(event => {
        // Map admin fields to legacy display format
        const imageUrl = event.image_url || event.image || '';
        const bookingUrl = event.link || event.booking_url || '#';
        const tag = tagDisplay[event.tag] || { text: 'Available', class: 'available' };
        const dateStr = event.event_datetime
            ? new Date(event.event_datetime).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' })
            : (event.date || 'TBA');
        const category = event.category || 'concert';

        return `
        <div class="event-card">
            <div class="event-image">
                ${imageUrl ? `<img src="${imageUrl}" alt="${event.title}" onerror="this.style.display='none'; this.parentElement.innerHTML='${categoryIcons[category] || '🎉'}<span class=\\'platform-badge admin\\'>JukeBob</span>';">` : categoryIcons[category] || '🎉'}
                <span class="platform-badge admin">JukeBob</span>
            </div>
            <div class="event-content">
                <div class="event-header">
                    <span class="event-category">${categoryNames[category] || 'Event'}</span>
                    <span class="availability-badge ${tag.class}">${tag.text}</span>
                </div>
                <h4 class="event-title">${event.title}</h4>
                <p class="event-venue">📍 ${event.venue}</p>
                <p class="event-date">📅 ${dateStr}</p>
                <p class="event-price">💰 ${event.price}</p>
                <div class="event-actions">
                    <button class="book-btn ${event.tag === 'sold_out' ? 'sold-out-btn' : ''}" 
                            onclick="bookEvent('${bookingUrl}')" 
                            ${event.tag === 'sold_out' ? 'disabled' : ''}>
                        ${event.tag === 'sold_out' ? '🚫 Sold Out' : 'Book Now ↗'}
                    </button>
                    <button class="track-btn" onclick="openBookingModal('${escapeHtml(JSON.stringify(event))}')">📝 Track</button>
                </div>
            </div>
        </div>
    `}).join('');
}


function escapeHtml(str) {
    return str.replace(/'/g, "\\'").replace(/"/g, '&quot;');
}

function bookEvent(url) {
    window.open(url, '_blank');
    showDJToast('Redirecting to booking platform...', 'info');
}

function openBookingModal(eventJson) {
    const event = JSON.parse(eventJson.replace(/&quot;/g, '"'));

    // Populate hidden fields
    document.getElementById('wtpt-event-id').value = event.id;
    document.getElementById('wtpt-event-title').value = event.title;
    document.getElementById('wtpt-event-platform').value = event.platform;
    document.getElementById('wtpt-event-venue').value = event.venue;
    document.getElementById('wtpt-event-date').value = event.date;

    // Show event info
    document.getElementById('booking-event-info').innerHTML = `
        <p><strong>${event.title}</strong></p>
        <p>📍 ${event.venue}</p>
        <p>📅 ${event.date}</p>
        <p>Platform: ${event.platform_name || event.platform}</p>
    `;

    document.getElementById('wtpt-booking-modal').style.display = 'flex';
}

function closeWTPTBookingModal() {
    document.getElementById('wtpt-booking-modal').style.display = 'none';
}

async function submitWTPTBooking(event) {
    event.preventDefault();

    const booking = {
        event_id: document.getElementById('wtpt-event-id').value,
        event_title: document.getElementById('wtpt-event-title').value,
        platform: document.getElementById('wtpt-event-platform').value,
        platform_booking_id: document.getElementById('wtpt-booking-id').value,
        user_name: document.getElementById('wtpt-user-name').value,
        user_email: document.getElementById('wtpt-user-email').value,
        user_phone: document.getElementById('wtpt-user-phone').value,
        tickets: parseInt(document.getElementById('wtpt-tickets').value),
        total_amount: parseFloat(document.getElementById('wtpt-amount').value),
        event_date: document.getElementById('wtpt-event-date').value,
        venue: document.getElementById('wtpt-event-venue').value
    };

    try {
        const response = await fetch('/api/wtpt/bookings', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(booking)
        });

        const data = await response.json();

        if (data.success) {
            showDJToast('🎉 Booking saved! View in My Bookings.', 'success');
            closeWTPTBookingModal();

            // Switch to bookings view
            showWTPTView('bookings');
            loadWTPTBookings();
        } else {
            showDJToast('Failed to save booking', 'error');
        }
    } catch (error) {
        console.error('Booking error:', error);
        showDJToast('Error saving booking', 'error');
    }
}

function showWTPTView(viewName) {
    // Update tabs
    document.querySelectorAll('.view-tab').forEach(tab => {
        tab.classList.remove('active');
    });
    event.target.classList.add('active');

    // Show view
    document.querySelectorAll('.wtpt-view').forEach(view => {
        view.classList.remove('active');
    });
    document.getElementById(`wtpt-${viewName}-view`).classList.add('active');

    if (viewName === 'bookings') {
        loadWTPTBookings();
    }
}

async function loadWTPTBookings() {
    const email = localStorage.getItem('wtpt_user_email') || '';

    try {
        const response = await fetch(`/api/wtpt/bookings?email=${email}`);
        const data = await response.json();

        wtptBookings = data.bookings || [];
        renderWTPTBookings();
    } catch (error) {
        console.error('Failed to load bookings:', error);
    }
}

function renderWTPTBookings() {
    const list = document.getElementById('my-bookings-list');

    if (!wtptBookings || wtptBookings.length === 0) {
        list.innerHTML = `
            <div class="no-bookings">
                <p>🎟️ No bookings yet! Find an event and book your tickets.</p>
            </div>
        `;
        return;
    }

    list.innerHTML = wtptBookings.map(booking => `
        <div class="booking-card">
            <div class="booking-info">
                <h4>${booking.event_title}</h4>
                <p>📍 ${booking.venue} | 📅 ${booking.event_date}</p>
                <p>🎫 ${booking.tickets} ticket(s) | 💰 ₹${booking.total_amount.toLocaleString()}</p>
                <p>Booking ID: ${booking.id} | Platform: ${booking.platform}</p>
            </div>
            <div class="booking-actions">
                <button class="invoice-btn" onclick="downloadInvoice('${booking.id}')">📄 Invoice</button>
            </div>
        </div>
    `).join('');
}

function downloadInvoice(bookingId) {
    window.open(`/api/wtpt/invoice/${bookingId}`, '_blank');
    showDJToast('Opening invoice...', 'info');
}

// Handle booking file upload (PDF or image)
async function handleBookingUpload(input) {
    if (input.files.length === 0) return;

    const file = input.files[0];
    showDJToast('Processing your booking...', 'info');

    // For now, we'll open the manual booking modal
    // In future, OCR/AI can parse the file automatically
    try {
        const formData = new FormData();
        formData.append('file', file);

        // Upload the file to extract booking info
        const response = await fetch('/api/tracker/upload', {
            method: 'POST',
            body: formData
        });

        const data = await response.json();

        if (data.success && data.tracker) {
            showDJToast('Confirmation uploaded! Please verify details.', 'success');
            // Open booking modal with any extracted info
            openManualBookingModal();
        } else {
            showDJToast('Could not parse file. Please enter manually.', 'warning');
            openManualBookingModal();
        }
    } catch (error) {
        console.error('Upload error:', error);
        showDJToast('Please enter booking details manually.', 'warning');
        openManualBookingModal();
    }

    input.value = ''; // Reset
}

// Open manual booking modal
function openManualBookingModal() {
    // Use the existing WTPT booking modal
    const modal = document.getElementById('wtpt-booking-modal');
    if (modal) {
        // Clear the hidden event fields since this is manual entry
        document.getElementById('wtpt-event-id').value = 'manual_' + Date.now();
        document.getElementById('wtpt-event-title').value = '';
        document.getElementById('wtpt-event-platform').value = 'manual';
        document.getElementById('wtpt-event-venue').value = '';
        document.getElementById('wtpt-event-date').value = '';

        // Update the info display for manual entry
        const infoDiv = document.getElementById('booking-event-info');
        if (infoDiv) {
            infoDiv.innerHTML = `
                <p><strong>Manual Booking Entry</strong></p>
                <p>Enter your booking confirmation details below</p>
            `;
        }

        modal.style.display = 'flex';
    }
}

// ============== TRACK SESSION ==============

let currentTrackers = [];

// Initialize Track Session on page load
function initTrackSession() {
    const uploadZone = document.getElementById('upload-zone');
    if (!uploadZone) return;

    // Drag and drop handlers
    uploadZone.addEventListener('dragover', (e) => {
        e.preventDefault();
        uploadZone.classList.add('drag-over');
    });

    uploadZone.addEventListener('dragleave', () => {
        uploadZone.classList.remove('drag-over');
    });

    uploadZone.addEventListener('drop', (e) => {
        e.preventDefault();
        uploadZone.classList.remove('drag-over');

        const files = e.dataTransfer.files;
        if (files.length > 0) {
            processTrackerFile(files[0]);
        }
    });

    // Load existing trackers
    loadTrackers();
}

// Handle file upload
async function handleTrackerUpload(input) {
    if (input.files.length > 0) {
        await processTrackerFile(input.files[0]);
        input.value = ''; // Reset input
    }
}

// Process uploaded file
async function processTrackerFile(file) {
    const allowedTypes = ['application/pdf', 'image/png', 'image/jpeg', 'image/jpg', 'image/gif', 'image/webp'];

    if (!allowedTypes.includes(file.type) && !file.name.match(/\.(pdf|png|jpg|jpeg|gif|webp)$/i)) {
        showDJToast('Please upload a PDF or image file', 'error');
        return;
    }

    // Show processing indicator
    document.getElementById('tracker-processing').style.display = 'block';

    try {
        const formData = new FormData();
        formData.append('file', file);

        const response = await fetch('/api/tracker/upload', {
            method: 'POST',
            body: formData
        });

        const data = await response.json();

        if (data.success) {
            showDJToast(`Tracker created: ${data.tracker.name}`, 'success');
            loadTrackers();
        } else {
            showDJToast('Error creating tracker', 'error');
        }
    } catch (error) {
        console.error('Upload error:', error);
        showDJToast('Error uploading file', 'error');
    } finally {
        document.getElementById('tracker-processing').style.display = 'none';
    }
}

// Load all trackers
async function loadTrackers() {
    try {
        const response = await fetch('/api/tracker/list');
        const data = await response.json();

        currentTrackers = data.trackers || [];
        renderTrackers();
    } catch (error) {
        console.error('Error loading trackers:', error);
    }
}

// Render trackers grid
function renderTrackers() {
    const grid = document.getElementById('trackers-grid');

    if (currentTrackers.length === 0) {
        grid.innerHTML = `
            <div class="no-trackers">
                <p>📚 No trackers yet! Upload a PDF or image to get started.</p>
                <button class="btn btn-primary" onclick="createDemoTracker()" style="margin-top: 15px;">
                    🧪 Create Demo Tracker
                </button>
            </div>
        `;
        return;
    }

    grid.innerHTML = currentTrackers.map(tracker => `
        <div class="tracker-item-card" data-tracker-id="${tracker.id}">
            <div style="display: flex; justify-content: space-between; align-items: center;">
                <h3>${tracker.name}</h3>
                <button onclick="deleteTrackerById('${tracker.id}')" 
                        style="background: none; border: none; color: #ef4444; cursor: pointer; font-size: 1.2rem;"
                        title="Delete Tracker">🗑️</button>
            </div>
            <div class="tracker-progress">
                <div class="tracker-progress-fill" style="width: ${tracker.progress_percent}%;"></div>
            </div>
            <p style="color: #888; font-size: 0.85rem; margin-bottom: 15px;">
                ${tracker.completed_items}/${tracker.total_items} completed (${tracker.progress_percent}%)
            </p>
            <div class="tracker-items-list">
                ${tracker.items.map(item => `
                    <div class="tracker-check-item ${item.completed ? 'completed' : ''}" 
                         onclick="toggleTrackerItem('${tracker.id}', '${item.id}', ${!item.completed})">
                        <div class="tracker-checkbox"></div>
                        <span class="tracker-item-name">${item.name}</span>
                    </div>
                `).join('')}
            </div>
        </div>
    `).join('');
}

// Toggle tracker item completion
async function toggleTrackerItem(trackerId, itemId, completed) {
    try {
        const response = await fetch(`/api/tracker/${trackerId}/item`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ item_id: itemId, completed: completed })
        });

        const data = await response.json();

        if (data.success) {
            // Update local tracker data
            const trackerIndex = currentTrackers.findIndex(t => t.id === trackerId);
            if (trackerIndex >= 0) {
                currentTrackers[trackerIndex] = data.tracker;
            }
            renderTrackers();
        }
    } catch (error) {
        console.error('Error updating item:', error);
        showDJToast('Error updating item', 'error');
    }
}

// Delete a tracker
async function deleteTrackerById(trackerId) {
    if (!confirm('Delete this tracker? This cannot be undone.')) return;

    try {
        const response = await fetch(`/api/tracker/${trackerId}`, {
            method: 'DELETE'
        });

        const data = await response.json();

        if (data.success) {
            showDJToast('Tracker deleted', 'info');
            loadTrackers();
        }
    } catch (error) {
        console.error('Error deleting tracker:', error);
        showDJToast('Error deleting tracker', 'error');
    }
}

// Create demo tracker
async function createDemoTracker() {
    try {
        const response = await fetch('/api/tracker/demo', {
            method: 'POST'
        });

        const data = await response.json();

        if (data.success) {
            showDJToast('Demo tracker created!', 'success');
            loadTrackers();
        }
    } catch (error) {
        console.error('Error creating demo:', error);
        showDJToast('Error creating demo tracker', 'error');
    }
}

// Initialize Track Session when tracker section is shown
const _origShowSectionTracker = showSection;
showSection = function (sectionName) {
    _origShowSectionTracker(sectionName);
    if (sectionName === 'tracker') {
        initTrackSession();
    }
};
