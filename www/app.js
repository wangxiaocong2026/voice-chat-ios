/* ═══════════════════════════════════════════════════════════
   Voice Chat — Client App v2
   WebRTC peer-to-peer audio with push-to-talk
   Optimized for iOS Safari PWA standalone mode
   - Background keepalive via silent oscillator
   - Auto-rejoin on app restart
   - Reconnection overlay
   ═══════════════════════════════════════════════════════════ */

// ─── State ────────────────────────────────────────────────
const state = {
  socket: null,
  roomId: null,
  myName: '',
  localStream: null,
  peers: new Map(),
  audioCtx: null,
  localAnalyser: null,
  isTalking: false,
  timerStart: 0,
  timerInterval: null,
  levelRAF: null,
  // Background keepalive
  silenceNode: null,
  keepaliveTimer: null,
  // Connection state
  connected: false,
  rejoining: false,
};

// ─── DOM ──────────────────────────────────────────────────
const $ = (id) => document.getElementById(id);
const dom = {
  joinScreen:  $('join-screen'),
  roomScreen:  $('room-screen'),
  joinForm:    $('join-form'),
  joinBtn:     $('join-btn'),
  joinError:   $('join-error'),
  roomInput:   $('room-input'),
  nameInput:   $('name-input'),
  roomName:    $('room-name'),
  peerCount:   $('peer-count'),
  connDot:     $('conn-status'),
  peersGrid:   $('peers-grid'),
  emptyHint:   $('empty-hint'),
  leaveBtn:    $('leave-btn'),
  pttBtn:      $('ptt-btn'),
  pttLabel:    $('ptt-label'),
  pttWrap:     $('ptt-wrap'),
  levelMeter:  $('level-meter'),
  remoteAudios:$('remote-audios'),
  minimizeBtn: $('minimize-btn'),
  reconnectOverlay: $('reconnect-overlay'),
  reconnectText:    $('reconnect-text'),
  serverUrlInput:   $('server-url'),
};

// ─── Config ───────────────────────────────────────────────
const ICE_SERVERS = {
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' },
  ]
};

const COLORS = [
  '#4facfe','#f5576c','#43e97b','#ffa726',
  '#ab47bc','#26c6da','#ff7043','#66bb6a',
];

// ─── LocalStorage helpers (persist across app restarts) ──
const store = {
  get(key) { try { return localStorage.getItem('vc_' + key); } catch(_) { return null; } },
  set(key, val) { try { localStorage.setItem('vc_' + key, val); } catch(_) {} },
  getJSON(key) { try { return JSON.parse(localStorage.getItem('vc_' + key)); } catch(_) { return null; } },
  setJSON(key, val) { try { localStorage.setItem('vc_' + key, JSON.stringify(val)); } catch(_) {} },
  remove(key) { try { localStorage.removeItem('vc_' + key); } catch(_) {} },
};

// ─── Socket Setup ─────────────────────────────────────────
function initSocket() {
  if (state.socket && state.socket.connected) return;

  // Priority: user input > localStorage > config.js > same origin
  const inputUrl = dom.serverUrlInput ? dom.serverUrlInput.value.trim() : '';
  const savedUrl = store.get('server_url') || '';
  const serverUrl = inputUrl || savedUrl || window.SERVER_URL || window.location.origin;

  // Save the URL being used
  if (inputUrl) store.set('server_url', inputUrl);

  state.socket = io(serverUrl, {
    transports: ['websocket', 'polling'],
    reconnection: true,
    reconnectionAttempts: Infinity,
    reconnectionDelay: 1000,
    reconnectionDelayMax: 5000,
    timeout: 10000,
  });
  const s = state.socket;

  s.on('connect', () => {
    state.connected = true;
    setConnStatus('connected');
    hideReconnecting();

    // If we have a room but are not joined (reconnect scenario), rejoin
    if (state.roomId && state.myName && !state.rejoining) {
      doJoinRoom(state.roomId, state.myName);
    }
    state.rejoining = false;
  });

  s.on('disconnect', (reason) => {
    state.connected = false;
    setConnStatus('connecting');

    if (reason === 'io server disconnect' || reason === 'transport close') {
      showReconnecting('连接断开，正在重连…');
    }
  });

  s.on('reconnect_attempt', () => {
    showReconnecting('正在重连…');
  });

  s.on('reconnect', () => {
    state.connected = true;
    setConnStatus('connected');
    hideReconnecting();

    // Rejoin room after reconnect
    if (state.roomId && state.myName) {
      state.rejoining = false;
      doJoinRoom(state.roomId, state.myName);
    }
  });

  s.on('reconnect_error', () => {
    showReconnecting('网络不稳定，持续重连中…');
  });

  // Peer events
  s.on('peer-joined', ({ peerId, name }) => {
    addPeer(peerId, name, true);
    renderPeers();
  });

  s.on('peer-left', ({ peerId }) => {
    removePeer(peerId);
    renderPeers();
  });

  // WebRTC signaling
  s.on('offer', ({ from, offer, name }) => handleOffer(from, offer, name));
  s.on('answer', ({ from, answer }) => handleAnswer(from, answer));
  s.on('ice-candidate', ({ from, candidate }) => handleRemoteICE(from, candidate));

  // Remote PTT
  s.on('ptt-start', ({ peerId }) => setPeerSpeaking(peerId, true));
  s.on('ptt-end',   ({ peerId }) => setPeerSpeaking(peerId, false));
}

// ─── Join Room ────────────────────────────────────────────
async function joinRoom(roomId, name) {
  state.roomId = roomId;
  state.myName = name;

  // Persist for auto-rejoin
  store.set('room', roomId);
  store.set('name', name);

  dom.joinBtn.disabled = true;
  dom.joinBtn.textContent = '正在连接…';

  // 1. Request microphone
  try {
    state.localStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      }
    });
  } catch (err) {
    showError('无法访问麦克风。请确保已授权麦克风权限。');
    dom.joinBtn.disabled = false;
    dom.joinBtn.textContent = '加入房间';
    return;
  }

  // Initially muted
  state.localStream.getAudioTracks().forEach(t => { t.enabled = false; });

  // 2. Init AudioContext (in user gesture context — unlocks iOS audio)
  initAudioContext();

  // 3. Start background keepalive (silent oscillator)
  startKeepalive();

  // 4. Connect Socket.IO and join
  initSocket();
  doJoinRoom(roomId, name);
}

function doJoinRoom(roomId, name) {
  if (!state.socket || !state.socket.connected) return;

  state.socket.emit('join-room', { roomId, name }, (res) => {
    if (res && res.success) {
      showRoom(roomId);
      dom.roomName.textContent = roomId;

      res.users.forEach(u => {
        if (!u.isSelf) addPeer(u.id, u.name, true);
      });
      renderPeers();

      dom.joinBtn.disabled = false;
      dom.joinBtn.textContent = '加入房间';
    }
  });
}

// ─── Leave Room ───────────────────────────────────────────
function leaveRoom() {
  // Stop local stream
  if (state.localStream) {
    state.localStream.getTracks().forEach(t => t.stop());
    state.localStream = null;
  }

  // Disconnect all peers
  state.peers.forEach((_, id) => removePeer(id));

  // Disconnect socket
  if (state.socket) {
    state.socket.disconnect();
    state.socket = null;
  }

  // Close AudioContext
  stopKeepalive();
  if (state.audioCtx && state.audioCtx.state !== 'closed') {
    state.audioCtx.close().catch(() => {});
    state.audioCtx = null;
  }

  // Stop level meter
  if (state.levelRAF) cancelAnimationFrame(state.levelRAF);

  // Clear saved room (don't auto-rejoin next time)
  store.remove('room');

  // Back to join page
  dom.roomScreen.classList.remove('active');
  dom.joinScreen.classList.add('active');
  dom.joinBtn.disabled = false;
  dom.joinBtn.textContent = '加入房间';

  state.roomId = null;
  state.isTalking = false;
  state.connected = false;
}

// ─── Background Keepalive ─────────────────────────────────
// On iOS Safari, playing audio keeps the page alive in background.
// We use a silent oscillator to prevent iOS from suspending the page,
// which keeps the WebSocket connection alive.
function startKeepalive() {
  if (!state.audioCtx || state.silenceNode) return;

  try {
    // Create a silent oscillator
    const osc = state.audioCtx.createOscillator();
    const gain = state.audioCtx.createGain();
    gain.gain.value = 0.001; // Nearly silent — below hearing threshold
    osc.connect(gain);
    gain.connect(state.audioCtx.destination);
    osc.frequency.value = 1; // 1 Hz — inaudible
    osc.type = 'sine';
    osc.start();

    state.silenceNode = { osc, gain };

    // Periodic keepalive ping to server
    state.keepaliveTimer = setInterval(() => {
      if (state.socket && state.socket.connected) {
        state.socket.emit('ping');
      }
      // Also keep AudioContext alive
      if (state.audioCtx && state.audioCtx.state === 'suspended') {
        state.audioCtx.resume();
      }
    }, 15000); // Every 15 seconds

    console.log('[keepalive] Started silent oscillator + ping timer');
  } catch (e) {
    console.warn('[keepalive] Failed to start:', e);
  }
}

function stopKeepalive() {
  if (state.silenceNode) {
    try { state.silenceNode.osc.stop(); } catch(_) {}
    state.silenceNode = null;
  }
  if (state.keepaliveTimer) {
    clearInterval(state.keepaliveTimer);
    state.keepaliveTimer = null;
  }
}

// ─── Peer Management ──────────────────────────────────────
function addPeer(peerId, name, initiator) {
  if (state.peers.has(peerId)) return;

  const pc = new RTCPeerConnection(ICE_SERVERS);
  const audioEl = document.createElement('audio');
  audioEl.autoplay = true;
  audioEl.playsInline = true;
  dom.remoteAudios.appendChild(audioEl);

  const peer = { pc, name, audioEl, speaking: false, initiator, iceQueue: [] };
  state.peers.set(peerId, peer);

  if (state.localStream) {
    state.localStream.getTracks().forEach(t => pc.addTrack(t, state.localStream));
  }

  pc.ontrack = (e) => {
    audioEl.srcObject = e.streams[0];
    audioEl.play().catch(() => {});
  };

  pc.onicecandidate = (e) => {
    if (e.candidate) {
      state.socket.emit('ice-candidate', { to: peerId, candidate: e.candidate });
    }
  };

  pc.oniceconnectionstatechange = () => {
    if (pc.iceConnectionState === 'failed') {
      pc.restartIce();
    }
  };

  if (initiator) {
    createOffer(peerId, peer);
  }
}

function removePeer(peerId) {
  const peer = state.peers.get(peerId);
  if (!peer) return;

  peer.pc.close();
  if (peer.audioEl) {
    peer.audioEl.srcObject = null;
    peer.audioEl.remove();
  }
  state.peers.delete(peerId);
}

// ─── WebRTC Negotiation ───────────────────────────────────
async function createOffer(peerId, peer) {
  try {
    const offer = await peer.pc.createOffer({
      offerToReceiveAudio: true,
      offerToReceiveVideo: false,
    });
    await peer.pc.setLocalDescription(offer);
    state.socket.emit('offer', { to: peerId, offer });
  } catch (err) {
    console.error('createOffer failed:', err);
  }
}

async function handleOffer(from, offer, name) {
  let peer = state.peers.get(from);
  if (!peer) {
    addPeer(from, name || '未知', false);
    peer = state.peers.get(from);
  }

  try {
    await peer.pc.setRemoteDescription(new RTCSessionDescription(offer));

    for (const c of peer.iceQueue) {
      await peer.pc.addIceCandidate(new RTCIceCandidate(c));
    }
    peer.iceQueue = [];

    const answer = await peer.pc.createAnswer();
    await peer.pc.setLocalDescription(answer);
    state.socket.emit('answer', { to: from, answer });
  } catch (err) {
    console.error('handleOffer failed:', err);
  }
}

async function handleAnswer(from, answer) {
  const peer = state.peers.get(from);
  if (!peer) return;

  try {
    await peer.pc.setRemoteDescription(new RTCSessionDescription(answer));

    for (const c of peer.iceQueue) {
      await peer.pc.addIceCandidate(new RTCIceCandidate(c));
    }
    peer.iceQueue = [];
  } catch (err) {
    console.error('handleAnswer failed:', err);
  }
}

async function handleRemoteICE(from, candidate) {
  const peer = state.peers.get(from);
  if (!peer) return;

  if (peer.pc.remoteDescription) {
    try {
      await peer.pc.addIceCandidate(new RTCIceCandidate(candidate));
    } catch (err) {
      console.warn('addIceCandidate failed:', err);
    }
  } else {
    peer.iceQueue.push(candidate);
  }
}

// ─── Audio Context ────────────────────────────────────────
function initAudioContext() {
  if (state.audioCtx) return;

  state.audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  state.localAnalyser = state.audioCtx.createAnalyser();
  state.localAnalyser.fftSize = 256;

  if (state.localStream) {
    const source = state.audioCtx.createMediaStreamSource(state.localStream);
    source.connect(state.localAnalyser);
  }
}

// ─── PTT & Drag (combined handler) ─────────────────────
function initPTT() {
  const btn = dom.pttBtn;
  const wrap = dom.pttWrap;
  let isDragging = false;
  let hasMoved = false;
  let isTalking = false;
  let dragStartX = 0, dragStartY = 0;
  let startX = 0, startY = 0;
  const DRAG_THRESHOLD = 8;

  // Restore saved position (using localStorage for persistence)
  const savedPos = store.getJSON('ptt_pos');
  if (savedPos) {
    try {
      const { x, y } = savedPos;
      wrap.style.left = x + 'px';
      wrap.style.top = y + 'px';
      wrap.style.right = 'auto';
      wrap.style.bottom = 'auto';
      wrap.style.transform = 'none';
    } catch (_) {}
  }

  // Restore minimized state
  if (store.get('ptt_min') === '1') {
    wrap.classList.add('minimized');
  }

  function onStart(clientX, clientY) {
    isDragging = true;
    hasMoved = false;
    dragStartX = clientX;
    dragStartY = clientY;
    const rect = wrap.getBoundingClientRect();
    startX = rect.left;
    startY = rect.top;
    if (!isTalking) {
      startTalking();
      isTalking = true;
    }
  }

  function onMove(clientX, clientY) {
    if (!isDragging) return;
    const dx = clientX - dragStartX;
    const dy = clientY - dragStartY;
    if (!hasMoved && (Math.abs(dx) > DRAG_THRESHOLD || Math.abs(dy) > DRAG_THRESHOLD)) {
      hasMoved = true;
      if (isTalking) {
        stopTalking();
        isTalking = false;
      }
      wrap.classList.add('dragging');
    }
    if (hasMoved) {
      let newX = startX + dx;
      let newY = startY + dy;
      const rect = wrap.getBoundingClientRect();
      const maxX = window.innerWidth - rect.width;
      const maxY = window.innerHeight - rect.height;
      newX = Math.max(8, Math.min(newX, maxX - 8));
      newY = Math.max(8, Math.min(newY, maxY - 8));
      wrap.style.left = newX + 'px';
      wrap.style.top = newY + 'px';
      wrap.style.right = 'auto';
      wrap.style.bottom = 'auto';
      wrap.style.transform = 'none';
    }
  }

  function onEnd() {
    if (!isDragging) return;
    isDragging = false;
    wrap.classList.remove('dragging');
    if (hasMoved) {
      const rect = wrap.getBoundingClientRect();
      store.setJSON('ptt_pos', { x: rect.left, y: rect.top });
    } else if (isTalking) {
      stopTalking();
    }
    isTalking = false;
  }

  // Touch events
  btn.addEventListener('touchstart', (e) => {
    if (e.touches.length === 1) {
      e.preventDefault();
      onStart(e.touches[0].clientX, e.touches[0].clientY);
    }
  }, { passive: false });

  document.addEventListener('touchmove', (e) => {
    if (!isDragging) return;
    if (e.touches.length === 1) {
      onMove(e.touches[0].clientX, e.touches[0].clientY);
      if (hasMoved) e.preventDefault();
    }
  }, { passive: false });

  document.addEventListener('touchend', onEnd);
  document.addEventListener('touchcancel', onEnd);

  // Mouse events
  btn.addEventListener('mousedown', (e) => {
    if (e.button === 0) {
      e.preventDefault();
      onStart(e.clientX, e.clientY);
    }
  });

  document.addEventListener('mousemove', (e) => {
    if (isDragging) onMove(e.clientX, e.clientY);
  });

  document.addEventListener('mouseup', onEnd);

  // Minimize toggle
  dom.minimizeBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const isMin = wrap.classList.toggle('minimized');
    store.set('ptt_min', isMin ? '1' : '0');
  });

  // Keyboard spacebar
  document.addEventListener('keydown', (e) => {
    if (e.code === 'Space' && !e.repeat && state.roomId && document.activeElement.tagName !== 'INPUT') {
      e.preventDefault();
      if (!isTalking) {
        startTalking();
        isTalking = true;
      }
    }
  });

  document.addEventListener('keyup', (e) => {
    if (e.code === 'Space' && isTalking) {
      e.preventDefault();
      stopTalking();
      isTalking = false;
    }
  });
}

// ─── PWA Registration ────────────────────────────────────
function registerPWA() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }
}

// ─── Talk Control ────────────────────────────────────────
function startTalking() {
  if (state.isTalking || !state.localStream) return;
  state.isTalking = true;

  // Resume AudioContext (iOS Safari required)
  if (state.audioCtx && state.audioCtx.state === 'suspended') {
    state.audioCtx.resume();
  }

  // Enable audio track
  state.localStream.getAudioTracks().forEach(t => { t.enabled = true; });

  if (state.socket && state.socket.connected) state.socket.emit('ptt-start');

  // UI feedback
  dom.pttBtn.classList.add('active');
  dom.pttWrap.classList.add('talking');
  dom.pttLabel.textContent = '正在说话';
  dom.levelMeter.classList.add('active');

  if (navigator.vibrate) navigator.vibrate(20);

  startLevelMeter();

  state.timerStart = Date.now();
  state.timerInterval = setInterval(() => {
    dom.pttLabel.textContent = formatTime(Date.now() - state.timerStart);
  }, 100);

  playBeep(880, 0.05, 0.08);
}

function stopTalking() {
  if (!state.isTalking) return;
  state.isTalking = false;

  state.localStream.getAudioTracks().forEach(t => { t.enabled = false; });

  if (state.socket && state.socket.connected) state.socket.emit('ptt-end');

  dom.pttBtn.classList.remove('active');
  dom.pttWrap.classList.remove('talking');
  dom.pttLabel.textContent = '按住说话';
  dom.levelMeter.classList.remove('active');

  clearInterval(state.timerInterval);

  if (state.levelRAF) {
    cancelAnimationFrame(state.levelRAF);
    state.levelRAF = null;
  }
  clearCanvas();

  playBeep(440, 0.05, 0.06);
}

// ─── Level Meter ──────────────────────────────────────────
function startLevelMeter() {
  if (!state.localAnalyser) return;

  const canvas = dom.levelMeter;
  const ctx = canvas.getContext('2d');
  const bufLen = state.localAnalyser.frequencyBinCount;
  const data = new Uint8Array(bufLen);

  function draw() {
    state.localRAF = requestAnimationFrame(draw);
    state.localAnalyser.getByteFrequencyData(data);

    ctx.clearRect(0, 0, canvas.width, canvas.height);

    const bars = 16;
    const barW = (canvas.width / bars) - 2;

    for (let i = 0; i < bars; i++) {
      const idx = Math.floor(i * bufLen / bars);
      const val = data[idx] / 255;
      const h = Math.max(3, val * canvas.height);

      const gradient = ctx.createLinearGradient(0, canvas.height, 0, canvas.height - h);
      gradient.addColorStop(0, '#43e97b');
      gradient.addColorStop(1, '#38f9d7');

      ctx.fillStyle = gradient;
      ctx.beginPath();
      ctx.roundRect(i * (barW + 2) + 1, canvas.height - h, barW, h, 2);
      ctx.fill();
    }
  }

  draw();
}

function clearCanvas() {
  const canvas = dom.levelMeter;
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, canvas.width, canvas.height);
}

// ─── Beep Sound ───────────────────────────────────────────
function playBeep(freq, duration, volume) {
  if (!state.audioCtx) return;
  try {
    const osc = state.audioCtx.createOscillator();
    const gain = state.audioCtx.createGain();
    osc.connect(gain);
    gain.connect(state.audioCtx.destination);
    osc.frequency.value = freq;
    osc.type = 'sine';
    gain.gain.setValueAtTime(volume, state.audioCtx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, state.audioCtx.currentTime + duration);
    osc.start(state.audioCtx.currentTime);
    osc.stop(state.audioCtx.currentTime + duration);
  } catch (_) {}
}

// ─── UI Helpers ───────────────────────────────────────────
function showRoom(roomId) {
  dom.joinScreen.classList.remove('active');
  dom.roomScreen.classList.add('active');
}

function showError(msg) {
  dom.joinError.textContent = msg;
  dom.joinError.classList.remove('hidden');
  setTimeout(() => dom.joinError.classList.add('hidden'), 5000);
}

function setConnStatus(status) {
  dom.connDot.className = `dot dot-${status}`;
}

function showReconnecting(text) {
  if (dom.reconnectOverlay) {
    dom.reconnectOverlay.classList.add('active');
    if (dom.reconnectText) dom.reconnectText.textContent = text || '正在重连…';
  }
}

function hideReconnecting() {
  if (dom.reconnectOverlay) {
    dom.reconnectOverlay.classList.remove('active');
  }
}

function setPeerSpeaking(peerId, speaking) {
  const peer = state.peers.get(peerId);
  if (!peer) return;
  peer.speaking = speaking;
  renderPeers();
}

function renderPeers() {
  const grid = dom.peersGrid;
  grid.innerHTML = '';

  let colorIdx = 0;

  if (state.myName) {
    grid.appendChild(createPeerCard('我', state.myName, state.isTalking, COLORS[colorIdx++]));
  }

  state.peers.forEach((peer, id) => {
    grid.appendChild(createPeerCard(id, peer.name, peer.speaking, COLORS[colorIdx++ % COLORS.length]));
  });

  const total = 1 + state.peers.size;
  dom.peerCount.textContent = `${total} 人`;

  if (state.peers.size === 0) {
    dom.emptyHint.classList.remove('hidden');
  } else {
    dom.emptyHint.classList.add('hidden');
  }
}

function createPeerCard(id, name, speaking, color) {
  const card = document.createElement('div');
  card.className = `peer-card${speaking ? ' speaking' : ''}`;
  card.dataset.peerId = id;

  const initial = (name || '?')[0].toUpperCase();

  card.innerHTML = `
    <div class="peer-avatar" style="background:${color}">
      ${initial}
      <div class="speaking-ring"></div>
    </div>
    <div class="peer-name">${escapeHTML(name)}</div>
    <div class="peer-status ${speaking ? 'active' : ''}">${speaking ? '● 说话中' : '○ 静默'}</div>
  `;

  return card;
}

function formatTime(ms) {
  const s = Math.floor(ms / 1000);
  const m = Math.floor(s / 60);
  const sec = s % 60;
  return `${m}:${String(sec).padStart(2, '0')}`;
}

function escapeHTML(str) {
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}


// ─── Event Bindings ───────────────────────────────────────
function initEvents() {
  dom.joinForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const roomId = dom.roomInput.value.trim();
    const name = dom.nameInput.value.trim();
    if (!roomId || !name) return;
    joinRoom(roomId, name);
  });

  dom.leaveBtn.addEventListener('click', () => {
    if (confirm('确定要离开房间吗？')) leaveRoom();
  });

  // Page visibility change — handle backgrounding/foregrounding
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      // Going to background — stop talking if active
      if (state.isTalking) {
        stopTalking();
      }
    } else {
      // Coming back to foreground
      if (state.audioCtx && state.audioCtx.state === 'suspended') {
        state.audioCtx.resume();
      }

      // If we have a room but socket is disconnected, force reconnect
      if (state.roomId && state.myName) {
        if (!state.socket || !state.socket.connected) {
          showReconnecting('正在重连…');
          initSocket();
        }
      }
    }
  });

  // iOS: Handle audio session interruptions (e.g. phone call)
  if ('onpagehide' in window) {
    window.addEventListener('pagehide', () => {
      if (state.isTalking) stopTalking();
    });
  }

  // Prevent iOS from sleeping while in room
  let wakeLock = null;
  async function requestWakeLock() {
    try {
      if ('wakeLock' in navigator) {
        wakeLock = await navigator.wakeLock.request('screen');
      }
    } catch (_) {}
  }

  // Request wake lock when joining room, release on leave
  const origJoin = doJoinRoom;
  const origLeave = leaveRoom;
  const _origJoinRoom = doJoinRoom;
}

// ─── Compatibility Check ──────────────────────────────────
function checkCompat() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    showError('你的浏览器不支持语音功能，请使用 Safari / Chrome / Firefox 最新版。');
    dom.joinBtn.disabled = true;
    return false;
  }
  if (typeof RTCPeerConnection === 'undefined' && typeof webkitRTCPeerConnection === 'undefined') {
    showError('你的浏览器不支持 WebRTC，请升级浏览器。');
    dom.joinBtn.disabled = true;
    return false;
  }
  const proto = location.protocol;
  const host = location.hostname;
  if (proto !== 'https:' && proto !== 'capacitor:' && proto !== 'file:' && host !== 'localhost' && host !== '127.0.0.1') {
    showError('语音功能需要 HTTPS 连接。');
    dom.joinBtn.disabled = true;
    return false;
  }
  return true;
}

// ─── Auto-Rejoin on App Start ────────────────────────────
async function tryAutoRejoin() {
  const savedRoom = store.get('room');
  const savedName = store.get('name');

  if (!savedRoom || !savedName) return false;

  // Pre-fill form
  dom.roomInput.value = savedRoom;
  dom.nameInput.value = savedName;

  // Show auto-rejoin prompt
  showReconnecting('正在自动重连到房间 ' + savedRoom + '…');

  try {
    // Request microphone permission
    state.localStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      }
    });

    state.localStream.getAudioTracks().forEach(t => { t.enabled = false; });

    state.roomId = savedRoom;
    state.myName = savedName;

    initAudioContext();
    startKeepalive();
    initSocket();

    return true;
  } catch (err) {
    console.warn('[auto-rejoin] Microphone permission denied:', err);
    hideReconnecting();
    return false;
  }
}

// ─── Init ─────────────────────────────────────────────────
function init() {
  checkCompat();
  initEvents();
  initPTT();
  registerPWA();

  // Restore last-used name
  const lastName = store.get('name');
  if (lastName) dom.nameInput.value = lastName;

  // Restore saved server URL
  const savedServer = store.get('server_url') || window.SERVER_URL || '';
  if (dom.serverUrlInput) dom.serverUrlInput.value = savedServer;

  // Save name on join
  dom.joinForm.addEventListener('submit', () => {
    store.set('name', dom.nameInput.value.trim());
  });

  // Try auto-rejoin if we have a saved room
  tryAutoRejoin();
}

document.addEventListener('DOMContentLoaded', init);
