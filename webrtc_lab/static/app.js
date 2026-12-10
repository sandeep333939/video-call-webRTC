(() => {
  "use strict";

  const ICE_CONFIG = {
    iceServers: [
      { urls: "stun:stun.l.google.com:19302" },
      { urls: "stun:stun1.l.google.com:19302" },
    ],
  };

  const dom = {
    joinForm: document.getElementById("joinForm"),
    nameInput: document.getElementById("nameInput"),
    roomInput: document.getElementById("roomInput"),
    joinBtn: document.getElementById("joinBtn"),
    leaveBtn: document.getElementById("leaveBtn"),
    copyLinkBtn: document.getElementById("copyLinkBtn"),
    signalStatus: document.getElementById("signalStatus"),
    peerBadge: document.getElementById("peerBadge"),
    videoSource: document.getElementById("videoSource"),
    audioSource: document.getElementById("audioSource"),
    previewBtn: document.getElementById("previewBtn"),
    syntheticBtn: document.getElementById("syntheticBtn"),
    videoGrid: document.getElementById("videoGrid"),
    localTile: document.getElementById("localTile"),
    localVideo: document.getElementById("localVideo"),
    localPlaceholder: document.getElementById("localPlaceholder"),
    localLabel: document.getElementById("localLabel"),
    localMediaMode: document.getElementById("localMediaMode"),
    localMicBadge: document.getElementById("localMicBadge"),
    localCamBadge: document.getElementById("localCamBadge"),
    toggleMicBtn: document.getElementById("toggleMicBtn"),
    toggleCamBtn: document.getElementById("toggleCamBtn"),
    shareScreenBtn: document.getElementById("shareScreenBtn"),
    toggleDrawerBtn: document.getElementById("toggleDrawerBtn"),
    labDrawer: document.getElementById("labDrawer"),
    chatMessages: document.getElementById("chatMessages"),
    chatForm: document.getElementById("chatForm"),
    chatInput: document.getElementById("chatInput"),
    statsContainer: document.getElementById("statsContainer"),
    eventLog: document.getElementById("eventLog"),
    clearLogsBtn: document.getElementById("clearLogsBtn"),
    toast: document.getElementById("toast"),
  };

  const state = {
    ws: null,
    peerId: null,
    room: null,
    name: "",
    inCall: false,
    localStream: null,
    cameraStream: null,
    screenStream: null,
    syntheticHandle: null,
    isSynthetic: false,
    isScreenSharing: false,
    micEnabled: true,
    camEnabled: true,
    peers: new Map(), // peerId -> PeerEntry
    statsTimer: null,
    heartbeatTimer: null,
    prevByteSnapshots: new Map(),
  };

  function logEvent(message, level = "info") {
    const entry = document.createElement("div");
    entry.className = `log-entry${level === "warn" ? " is-warn" : level === "error" ? " is-error" : ""}`;
    const time = new Date().toLocaleTimeString([], { hour12: false });
    entry.textContent = `[${time}] ${message}`;
    dom.eventLog.appendChild(entry);
    dom.eventLog.scrollTop = dom.eventLog.scrollHeight;
  }

  let toastTimeout = null;
  function showToast(text) {
    dom.toast.textContent = text;
    dom.toast.hidden = false;
    clearTimeout(toastTimeout);
    toastTimeout = setTimeout(() => {
      dom.toast.hidden = true;
    }, 2600);
  }

  function setSignalStatus(mode, label) {
    dom.signalStatus.className = `pill pill-${mode}`;
    dom.signalStatus.textContent = label;
  }

  function updateGridCount() {
    dom.videoGrid.dataset.count = String(dom.videoGrid.children.length);
  }

  function updateLocalIndicators() {
    const hasAudio = Boolean(state.localStream?.getAudioTracks().length);
    const hasVideo = Boolean(state.localStream?.getVideoTracks().length);
    const micOn = hasAudio && state.micEnabled;
    const camOn = hasVideo && (state.camEnabled || state.isScreenSharing);

    dom.localMicBadge.textContent = micOn ? "Mic On" : "Mic Off";
    dom.localMicBadge.className = `badge ${micOn ? "badge-ok" : "badge-off"}`;

    dom.localCamBadge.textContent = state.isScreenSharing ? "Screen" : camOn ? "Cam On" : "Cam Off";
    dom.localCamBadge.className = `badge ${camOn ? "badge-ok" : "badge-off"}`;

    dom.localPlaceholder.hidden = camOn;
    dom.localTile.classList.toggle("is-mirrored", !state.isScreenSharing && !state.isSynthetic);
    dom.localMediaMode.hidden = !state.isSynthetic;

    dom.toggleMicBtn.disabled = !hasAudio;
    dom.toggleCamBtn.disabled = !hasVideo || state.isScreenSharing;
    dom.shareScreenBtn.disabled = !state.inCall && !state.localStream;

    dom.toggleMicBtn.classList.toggle("is-off", hasAudio && !state.micEnabled);
    dom.toggleMicBtn.querySelector("span").textContent = state.micEnabled ? "Mute" : "Unmute";

    dom.toggleCamBtn.classList.toggle("is-off", hasVideo && !state.camEnabled);
    dom.toggleCamBtn.querySelector("span").textContent = state.camEnabled ? "Stop Video" : "Start Video";

    dom.shareScreenBtn.classList.toggle("is-active", state.isScreenSharing);
    dom.shareScreenBtn.querySelector("span").textContent = state.isScreenSharing ? "Stop Share" : "Share Screen";
  }

  async function populateDevices() {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const prevVideo = dom.videoSource.value;
      const prevAudio = dom.audioSource.value;
      dom.videoSource.innerHTML = "";
      dom.audioSource.innerHTML = "";

      const videoInputs = devices.filter((d) => d.kind === "videoinput");
      const audioInputs = devices.filter((d) => d.kind === "audioinput");

      if (videoInputs.length === 0) {
        dom.videoSource.add(new Option("No camera detected", ""));
      } else {
        videoInputs.forEach((d, idx) => {
          dom.videoSource.add(new Option(d.label || `Camera ${idx + 1}`, d.deviceId));
        });
        if ([...dom.videoSource.options].some((o) => o.value === prevVideo)) {
          dom.videoSource.value = prevVideo;
        }
      }

      if (audioInputs.length === 0) {
        dom.audioSource.add(new Option("No microphone detected", ""));
      } else {
        audioInputs.forEach((d, idx) => {
          dom.audioSource.add(new Option(d.label || `Microphone ${idx + 1}`, d.deviceId));
        });
        if ([...dom.audioSource.options].some((o) => o.value === prevAudio)) {
          dom.audioSource.value = prevAudio;
        }
      }
    } catch (err) {
      logEvent(`Device enumeration skipped: ${err.message}`, "warn");
    }
  }

  function stopSyntheticStream() {
    if (state.syntheticHandle) {
      state.syntheticHandle.stop();
      state.syntheticHandle = null;
    }
    state.isSynthetic = false;
  }

  function createSyntheticStream(label) {
    stopSyntheticStream();
    const canvas = document.createElement("canvas");
    canvas.width = 640;
    canvas.height = 360;
    const ctx = canvas.getContext("2d");
    let animId = 0;
    let phase = 0;

    const render = () => {
      phase += 0.03;
      const grad = ctx.createLinearGradient(0, 0, canvas.width, canvas.height);
      grad.addColorStop(0, "#0f172a");
      grad.addColorStop(1, "#1e3a8a");
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      // Animated waveform circle
      const cx = canvas.width / 2;
      const cy = canvas.height / 2 - 14;
      const radius = 52 + Math.sin(phase * 2) * 8;
      ctx.beginPath();
      ctx.arc(cx, cy, radius, 0, Math.PI * 2);
      ctx.strokeStyle = "#60a5fa";
      ctx.lineWidth = 4;
      ctx.stroke();

      ctx.fillStyle = "#e2e8f0";
      ctx.font = "600 22px system-ui, sans-serif";
      ctx.textAlign = "center";
      ctx.fillText(label || "WebRTC Lab Test Stream", cx, cy + 92);

      ctx.fillStyle = "#93c5fd";
      ctx.font = "14px ui-monospace, monospace";
      ctx.fillText(new Date().toLocaleTimeString([], { hour12: false }), cx, cy + 120);

      animId = requestAnimationFrame(render);
    };
    render();

    const stream = canvas.captureStream(24);

    let audioCtx = null;
    try {
      const AudioContextCtor = window.AudioContext || window.webkitAudioContext;
      if (AudioContextCtor) {
        audioCtx = new AudioContextCtor();
        const dest = audioCtx.createMediaStreamDestination();
        const osc = audioCtx.createOscillator();
        const gain = audioCtx.createGain();
        osc.frequency.value = 220;
        gain.gain.value = 0.002; // very quiet test tone
        osc.connect(gain);
        gain.connect(dest);
        osc.start();
        dest.stream.getAudioTracks().forEach((t) => stream.addTrack(t));
      }
    } catch {
      // AudioContext optional for synthetic stream
    }

    state.syntheticHandle = {
      stop() {
        cancelAnimationFrame(animId);
        if (audioCtx && audioCtx.state !== "closed") {
          audioCtx.close().catch(() => {});
        }
      },
    };
    state.isSynthetic = true;
    return stream;
  }

  function stopStreamTracks(stream) {
    if (!stream) return;
    stream.getTracks().forEach((t) => t.stop());
  }

  async function acquireLocalMedia({ preferSynthetic = false } = {}) {
    if (preferSynthetic || !navigator.mediaDevices?.getUserMedia) {
      stopStreamTracks(state.cameraStream);
      state.cameraStream = createSyntheticStream(dom.nameInput.value.trim() || "Lab Test");
      state.localStream = state.cameraStream;
      state.micEnabled = true;
      state.camEnabled = true;
      dom.localVideo.srcObject = state.localStream;
      updateLocalIndicators();
      syncTracksToPeers();
      logEvent("Using synthetic canvas/audio test stream.");
      return state.localStream;
    }

    const videoId = dom.videoSource.value;
    const audioId = dom.audioSource.value;
    const constraints = {
      video: videoId ? { deviceId: { exact: videoId } } : true,
      audio: audioId ? { deviceId: { exact: audioId } } : true,
    };

    try {
      const stream = await navigator.mediaDevices.getUserMedia(constraints);
      stopSyntheticStream();
      stopStreamTracks(state.cameraStream);
      state.cameraStream = stream;
      state.localStream = stream;
      state.micEnabled = true;
      state.camEnabled = true;
      dom.localVideo.srcObject = stream;
      await populateDevices();
      updateLocalIndicators();
      syncTracksToPeers();
      logEvent("Acquired local camera & microphone.");
      return stream;
    } catch (err) {
      logEvent(`getUserMedia failed (${err.name}): ${err.message}. Falling back to test stream.`, "warn");
      showToast("Camera/mic unavailable — switched to test stream");
      return acquireLocalMedia({ preferSynthetic: true });
    }
  }

  function syncTracksToPeers() {
    if (!state.localStream) return;
    const audioTrack = state.localStream.getAudioTracks()[0] || null;
    const videoTrack = state.isScreenSharing
      ? state.screenStream?.getVideoTracks()[0] || null
      : state.localStream.getVideoTracks()[0] || null;

    for (const entry of state.peers.values()) {
      const senders = entry.pc.getSenders();
      const audioSender = senders.find((s) => s.track?.kind === "audio" || s.dtmf);
      const videoSender = senders.find((s) => s.track?.kind === "video");

      if (audioTrack) {
        if (audioSender) audioSender.replaceTrack(audioTrack).catch(() => {});
        else entry.pc.addTrack(audioTrack, state.localStream);
      }
      if (videoTrack) {
        if (videoSender) videoSender.replaceTrack(videoTrack).catch(() => {});
        else entry.pc.addTrack(videoTrack, state.localStream);
      }
    }
  }

  function broadcastMediaState() {
    sendSignal({
      type: "media-state",
      micEnabled: state.micEnabled,
      camEnabled: state.camEnabled || state.isScreenSharing,
      isScreenSharing: state.isScreenSharing,
    });
  }

  function toggleMic() {
    if (!state.localStream) return;
    state.micEnabled = !state.micEnabled;
    state.localStream.getAudioTracks().forEach((t) => {
      t.enabled = state.micEnabled;
    });
    updateLocalIndicators();
    broadcastMediaState();
  }

  function toggleCam() {
    if (!state.localStream || state.isScreenSharing) return;
    state.camEnabled = !state.camEnabled;
    state.localStream.getVideoTracks().forEach((t) => {
      t.enabled = state.camEnabled;
    });
    updateLocalIndicators();
    broadcastMediaState();
  }

  async function toggleScreenShare() {
    if (state.isScreenSharing) {
      await stopScreenShare();
      return;
    }
    if (!navigator.mediaDevices?.getDisplayMedia) {
      showToast("Screen sharing is not supported in this browser.");
      return;
    }

    try {
      const screenStream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
      const screenTrack = screenStream.getVideoTracks()[0];
      state.screenStream = screenStream;
      state.isScreenSharing = true;

      screenTrack.onended = () => {
        stopScreenShare();
      };

      const previewStream = new MediaStream([screenTrack]);
      state.localStream?.getAudioTracks().forEach((t) => previewStream.addTrack(t));
      dom.localVideo.srcObject = previewStream;

      for (const entry of state.peers.values()) {
        const videoSender = entry.pc.getSenders().find((s) => s.track?.kind === "video");
        if (videoSender) {
          await videoSender.replaceTrack(screenTrack);
        } else {
          entry.pc.addTrack(screenTrack, previewStream);
        }
      }

      updateLocalIndicators();
      broadcastMediaState();
      logEvent("Started screen sharing.");
    } catch (err) {
      if (err.name !== "AbortError") {
        logEvent(`Screen share error: ${err.message}`, "warn");
      }
    }
  }

  async function stopScreenShare() {
    if (!state.isScreenSharing) return;
    stopStreamTracks(state.screenStream);
    state.screenStream = null;
    state.isScreenSharing = false;

    if (state.localStream) {
      dom.localVideo.srcObject = state.localStream;
      const camTrack = state.localStream.getVideoTracks()[0] || null;
      if (camTrack) {
        for (const entry of state.peers.values()) {
          const videoSender = entry.pc.getSenders().find((s) => s.track?.kind === "video");
          if (videoSender) await videoSender.replaceTrack(camTrack).catch(() => {});
        }
      }
    }
    updateLocalIndicators();
    broadcastMediaState();
    logEvent("Stopped screen sharing.");
  }

  function createRemoteTile(peerId, name) {
    const tile = document.createElement("article");
    tile.className = "video-tile";
    tile.id = `tile-${peerId}`;

    const video = document.createElement("video");
    video.autoplay = true;
    video.playsInline = true;

    const placeholder = document.createElement("div");
    placeholder.className = "tile-placeholder";
    const avatar = document.createElement("div");
    avatar.className = "avatar-circle";
    avatar.textContent = (name || "P").slice(0, 2).toUpperCase();
    const waitText = document.createElement("span");
    waitText.textContent = "Connecting video...";
    placeholder.append(avatar, waitText);

    const overlay = document.createElement("div");
    overlay.className = "tile-overlay";

    const identity = document.createElement("div");
    identity.className = "tile-identity";
    const nameEl = document.createElement("span");
    nameEl.className = "tile-name";
    nameEl.textContent = `${name} (${peerId})`;
    identity.appendChild(nameEl);

    const indicators = document.createElement("div");
    indicators.className = "tile-indicators";
    const connBadge = document.createElement("span");
    connBadge.className = "badge badge-warn";
    connBadge.textContent = "new";
    const micBadge = document.createElement("span");
    micBadge.className = "badge badge-ok";
    micBadge.textContent = "Mic On";
    indicators.append(connBadge, micBadge);

    overlay.append(identity, indicators);
    tile.append(video, placeholder, overlay);
    dom.videoGrid.appendChild(tile);
    updateGridCount();

    return { tile, video, placeholder, connBadge, micBadge };
  }

  function createPeerEntry(peerId, name) {
    if (state.peers.has(peerId)) {
      return state.peers.get(peerId);
    }

    const pc = new RTCPeerConnection(ICE_CONFIG);
    const ui = createRemoteTile(peerId, name);
    const polite = state.peerId < peerId;

    const entry = {
      peerId,
      name,
      pc,
      ui,
      polite,
      makingOffer: false,
      ignoreOffer: false,
      pendingCandidates: [],
      remoteStream: new MediaStream(),
      dataChannel: null,
    };

    ui.video.srcObject = entry.remoteStream;

    if (state.localStream) {
      for (const track of state.localStream.getTracks()) {
        const outgoingTrack =
          track.kind === "video" && state.isScreenSharing
            ? state.screenStream?.getVideoTracks()[0] || track
            : track;
        pc.addTrack(outgoingTrack, state.localStream);
      }
    }

    // Impolite peer creates the initial DataChannel so both sides never duplicate it
    if (!polite) {
      const channel = pc.createDataChannel("chat", { ordered: true });
      attachDataChannel(entry, channel);
    }

    pc.ondatachannel = (event) => {
      attachDataChannel(entry, event.channel);
    };

    pc.ontrack = (event) => {
      const track = event.track;
      if (!entry.remoteStream.getTracks().some((t) => t.id === track.id)) {
        entry.remoteStream.addTrack(track);
      }
      if (track.kind === "video") {
        ui.placeholder.hidden = true;
        track.onmute = () => {
          ui.placeholder.hidden = false;
        };
        track.onunmute = () => {
          ui.placeholder.hidden = true;
        };
      }
      logEvent(`Received remote ${track.kind} track from ${name} (${peerId}).`);
    };

    pc.onicecandidate = ({ candidate }) => {
      if (candidate) {
        sendSignal({
          type: "ice-candidate",
          target: peerId,
          candidate,
        });
      }
    };

    pc.onnegotiationneeded = async () => {
      try {
        entry.makingOffer = true;
        await pc.setLocalDescription();
        sendSignal({
          type: "offer",
          target: peerId,
          description: pc.localDescription,
        });
        logEvent(`Sent SDP offer to ${name} (${peerId}).`);
      } catch (err) {
        logEvent(`Negotiation error with ${peerId}: ${err.message}`, "error");
      } finally {
        entry.makingOffer = false;
      }
    };

    pc.oniceconnectionstatechange = () => {
      const iceState = pc.iceConnectionState;
      ui.connBadge.textContent = iceState;
      ui.connBadge.className =
        iceState === "connected" || iceState === "completed"
          ? "badge badge-ok"
          : iceState === "failed" || iceState === "disconnected"
          ? "badge badge-off"
          : "badge badge-warn";

      logEvent(`ICE state [${peerId}]: ${iceState}`, iceState === "failed" ? "error" : "info");
      if (iceState === "failed" && typeof pc.restartIce === "function") {
        pc.restartIce();
      }
    };

    pc.onconnectionstatechange = () => {
      logEvent(`PeerConnection [${peerId}]: ${pc.connectionState}`);
    };

    state.peers.set(peerId, entry);
    return entry;
  }

  function attachDataChannel(entry, channel) {
    entry.dataChannel = channel;
    channel.onopen = () => {
      logEvent(`RTCDataChannel open with ${entry.name} (${entry.peerId}).`);
    };
    channel.onclose = () => {
      logEvent(`RTCDataChannel closed with ${entry.peerId}.`, "warn");
    };
    channel.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data);
        if (msg.type === "chat") {
          appendChatMessage(entry.name, msg.text, false, "P2P");
        }
      } catch {
        appendChatMessage(entry.name, String(event.data), false, "P2P");
      }
    };
  }

  function removePeer(peerId) {
    const entry = state.peers.get(peerId);
    if (!entry) return;
    entry.dataChannel?.close();
    entry.pc.close();
    entry.ui.tile.remove();
    state.peers.delete(peerId);
    state.prevByteSnapshots.delete(peerId);
    updateGridCount();
    logEvent(`Peer ${entry.name} (${peerId}) disconnected.`);
  }

  async function handleSignalingMessage(msg) {
    switch (msg.type) {
      case "joined": {
        state.peerId = msg.peerId;
        state.room = msg.room;
        state.inCall = true;
        dom.peerBadge.textContent = `ID: ${msg.peerId}`;
        setSignalStatus("connected", `Room: ${msg.room}`);
        dom.joinBtn.hidden = true;
        dom.leaveBtn.hidden = false;
        dom.nameInput.disabled = true;
        dom.roomInput.disabled = true;
        updateLocalIndicators();

        logEvent(`Joined room '${msg.room}' as ${msg.name} (${msg.peerId}).`);
        for (const peer of msg.peers || []) {
          createPeerEntry(peer.peerId, peer.name);
        }
        startStatsPolling();
        broadcastMediaState();
        break;
      }

      case "peer-joined": {
        logEvent(`Peer joined: ${msg.name} (${msg.peerId}).`);
        createPeerEntry(msg.peerId, msg.name);
        broadcastMediaState();
        break;
      }

      case "peer-left": {
        removePeer(msg.peerId);
        break;
      }

      case "offer":
      case "answer": {
        const fromId = msg.from;
        const entry = createPeerEntry(fromId, msg.fromName || fromId);
        const description = msg.description;
        const pc = entry.pc;

        const offerCollision =
          description.type === "offer" &&
          (entry.makingOffer || pc.signalingState !== "stable");

        entry.ignoreOffer = !entry.polite && offerCollision;
        if (entry.ignoreOffer) {
          logEvent(`Ignored colliding offer from ${fromId} (impolite).`, "warn");
          return;
        }

        try {
          await pc.setRemoteDescription(description);
          while (entry.pendingCandidates.length > 0) {
            const candidate = entry.pendingCandidates.shift();
            await pc.addIceCandidate(candidate);
          }
          if (description.type === "offer") {
            await pc.setLocalDescription();
            sendSignal({
              type: "answer",
              target: fromId,
              description: pc.localDescription,
            });
            logEvent(`Sent SDP answer to ${entry.name} (${fromId}).`);
          }
        } catch (err) {
          logEvent(`SDP handling error (${fromId}): ${err.message}`, "error");
        }
        break;
      }

      case "ice-candidate": {
        const entry = state.peers.get(msg.from);
        if (!entry || !msg.candidate) return;
        try {
          if (entry.pc.remoteDescription) {
            await entry.pc.addIceCandidate(msg.candidate);
          } else {
            entry.pendingCandidates.push(msg.candidate);
          }
        } catch (err) {
          if (!entry.ignoreOffer) {
            logEvent(`ICE candidate error (${msg.from}): ${err.message}`, "warn");
          }
        }
        break;
      }

      case "media-state": {
        const entry = state.peers.get(msg.from);
        if (!entry) return;
        entry.ui.micBadge.textContent = msg.micEnabled ? "Mic On" : "Mic Off";
        entry.ui.micBadge.className = `badge ${msg.micEnabled ? "badge-ok" : "badge-off"}`;
        if (typeof msg.camEnabled === "boolean") {
          entry.ui.placeholder.hidden = msg.camEnabled;
        }
        break;
      }

      case "chat": {
        appendChatMessage(msg.fromName || msg.from, msg.text, false, "WS");
        break;
      }

      case "error": {
        logEvent(`Server error: ${msg.message}`, "error");
        showToast(msg.message);
        break;
      }

      case "pong":
        break;
    }
  }

  function sendSignal(payload) {
    if (state.ws && state.ws.readyState === WebSocket.OPEN) {
      state.ws.send(JSON.stringify(payload));
    }
  }

  function connectWebSocket(room, name) {
    const wsProto = location.protocol === "https:" ? "wss:" : "ws:";
    const wsUrl = `${wsProto}//${location.host}/ws`;
    setSignalStatus("connecting", "Connecting...");

    const ws = new WebSocket(wsUrl);
    state.ws = ws;

    ws.onopen = () => {
      logEvent(`WebSocket connected (${wsUrl}).`);
      sendSignal({ type: "join", room, name });
      clearInterval(state.heartbeatTimer);
      state.heartbeatTimer = setInterval(() => {
        sendSignal({ type: "ping", ts: Date.now() });
      }, 20000);
    };

    ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data);
        handleSignalingMessage(msg);
      } catch (err) {
        logEvent(`Malformed signaling message: ${err.message}`, "error");
      }
    };

    ws.onclose = () => {
      clearInterval(state.heartbeatTimer);
      if (state.ws === ws) {
        cleanupCallState(false);
        setSignalStatus("idle", "Disconnected");
        logEvent("WebSocket disconnected.", "warn");
      }
    };

    ws.onerror = () => {
      logEvent("WebSocket transport error.", "error");
    };
  }

  function cleanupCallState(closeWs = true) {
    clearInterval(state.statsTimer);
    clearInterval(state.heartbeatTimer);
    state.statsTimer = null;

    for (const peerId of [...state.peers.keys()]) {
      removePeer(peerId);
    }

    if (closeWs && state.ws) {
      try {
        sendSignal({ type: "leave" });
        state.ws.close();
      } catch {
        // ignore
      }
    }
    state.ws = null;
    state.peerId = null;
    state.room = null;
    state.inCall = false;

    dom.peerBadge.textContent = "ID: —";
    dom.joinBtn.hidden = false;
    dom.leaveBtn.hidden = true;
    dom.nameInput.disabled = false;
    dom.roomInput.disabled = false;
    dom.statsContainer.innerHTML = `<p class="empty-hint">Connect to a peer to inspect ICE candidates, RTT, bitrate, and codecs.</p>`;
    updateLocalIndicators();
  }

  function appendChatMessage(sender, text, isSelf, transport) {
    const hint = dom.chatMessages.querySelector(".empty-hint");
    if (hint) hint.remove();

    const item = document.createElement("div");
    item.className = `chat-msg${isSelf ? " is-self" : ""}`;

    const meta = document.createElement("div");
    meta.className = "chat-meta";
    const who = document.createElement("strong");
    who.textContent = sender;
    const tag = document.createElement("span");
    tag.textContent = `${transport} · ${new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
    meta.append(who, tag);

    const body = document.createElement("div");
    body.className = "chat-text";
    body.textContent = text;

    item.append(meta, body);
    dom.chatMessages.appendChild(item);
    dom.chatMessages.scrollTop = dom.chatMessages.scrollHeight;
  }

  function startStatsPolling() {
    clearInterval(state.statsTimer);
    state.statsTimer = setInterval(async () => {
      if (state.peers.size === 0) {
        dom.statsContainer.innerHTML = `<p class="empty-hint">Waiting for another peer to join room <code>${escapeHtml(state.room || "")}</code>...</p>`;
        return;
      }

      const cards = [];
      for (const entry of state.peers.values()) {
        try {
          const report = await entry.pc.getStats();
          cards.push(renderPeerStatsCard(entry, report));
        } catch {
          // ignore closed peer
        }
      }
      dom.statsContainer.innerHTML = cards.join("");
    }, 1000);
  }

  function renderPeerStatsCard(entry, report) {
    let rttMs = "—";
    let candidateType = "—";
    let bytesRecv = 0;
    let bytesSent = 0;
    let packetsLost = 0;
    let resolution = "—";
    let fps = "—";

    const localCandidates = new Map();
    const remoteCandidates = new Map();
    let activePair = null;

    report.forEach((stat) => {
      if (stat.type === "local-candidate") localCandidates.set(stat.id, stat);
      if (stat.type === "remote-candidate") remoteCandidates.set(stat.id, stat);
      if (stat.type === "transport" && stat.selectedCandidatePairId) {
        activePair = report.get(stat.selectedCandidatePairId);
      }
      if (stat.type === "candidate-pair" && stat.nominated && stat.state === "succeeded" && !activePair) {
        activePair = stat;
      }
      if (stat.type === "inbound-rtp" && !stat.isRemote) {
        bytesRecv += stat.bytesReceived || 0;
        packetsLost += stat.packetsLost || 0;
        if (stat.kind === "video") {
          if (stat.frameWidth && stat.frameHeight) {
            resolution = `${stat.frameWidth}x${stat.frameHeight}`;
          }
          if (typeof stat.framesPerSecond === "number") {
            fps = `${Math.round(stat.framesPerSecond)}`;
          }
        }
      }
      if (stat.type === "outbound-rtp" && !stat.isRemote) {
        bytesSent += stat.bytesSent || 0;
      }
    });

    if (activePair) {
      if (typeof activePair.currentRoundTripTime === "number") {
        rttMs = `${Math.round(activePair.currentRoundTripTime * 1000)} ms`;
      }
      const lc = localCandidates.get(activePair.localCandidateId);
      const rc = remoteCandidates.get(activePair.remoteCandidateId);
      if (lc || rc) {
        candidateType = `${lc?.candidateType || "?"} → ${rc?.candidateType || "?"}`;
      }
    }

    const now = performance.now();
    const prev = state.prevByteSnapshots.get(entry.peerId);
    let rxKbps = "—";
    let txKbps = "—";
    if (prev && now > prev.ts) {
      const dt = (now - prev.ts) / 1000;
      rxKbps = `${Math.max(0, Math.round(((bytesRecv - prev.bytesRecv) * 8) / dt / 1000))} kbps`;
      txKbps = `${Math.max(0, Math.round(((bytesSent - prev.bytesSent) * 8) / dt / 1000))} kbps`;
    }
    state.prevByteSnapshots.set(entry.peerId, { ts: now, bytesRecv, bytesSent });

    return `
      <div class="stat-card">
        <h3>
          <span>${escapeHtml(entry.name)} (${escapeHtml(entry.peerId)})</span>
          <span class="badge ${entry.pc.iceConnectionState === "connected" ? "badge-ok" : "badge-warn"}">${escapeHtml(entry.pc.iceConnectionState)}</span>
        </h3>
        <div class="stat-grid">
          <div class="stat-row"><span>ICE Pair</span><strong>${escapeHtml(candidateType)}</strong></div>
          <div class="stat-row"><span>RTT</span><strong>${rttMs}</strong></div>
          <div class="stat-row"><span>Inbound</span><strong>${rxKbps}</strong></div>
          <div class="stat-row"><span>Outbound</span><strong>${txKbps}</strong></div>
          <div class="stat-row"><span>Video</span><strong>${resolution} @ ${fps} fps</strong></div>
          <div class="stat-row"><span>Packets Lost</span><strong>${packetsLost}</strong></div>
        </div>
      </div>
    `;
  }

  function escapeHtml(value) {
    return String(value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  // Event bindings
  dom.joinForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const name = dom.nameInput.value.trim() || "Guest";
    const room = dom.roomInput.value.trim() || "lab-room";
    state.name = name;
    dom.localLabel.textContent = `${name} (You)`;

    const url = new URL(location.href);
    url.searchParams.set("room", room);
    history.replaceState(null, "", url.toString());

    if (!state.localStream) {
      await acquireLocalMedia();
    }
    connectWebSocket(room, name);
  });

  dom.leaveBtn.addEventListener("click", () => {
    cleanupCallState(true);
    setSignalStatus("idle", "Disconnected");
    logEvent("Left the call.");
  });

  dom.copyLinkBtn.addEventListener("click", async () => {
    const room = dom.roomInput.value.trim() || "lab-room";
    const url = new URL(location.href);
    url.searchParams.set("room", room);
    try {
      await navigator.clipboard.writeText(url.toString());
      showToast("Room link copied to clipboard");
    } catch {
      showToast(url.toString());
    }
  });

  dom.previewBtn.addEventListener("click", () => acquireLocalMedia());
  dom.syntheticBtn.addEventListener("click", () => acquireLocalMedia({ preferSynthetic: true }));

  dom.videoSource.addEventListener("change", () => {
    if (state.localStream && !state.isSynthetic) acquireLocalMedia();
  });
  dom.audioSource.addEventListener("change", () => {
    if (state.localStream && !state.isSynthetic) acquireLocalMedia();
  });

  dom.toggleMicBtn.addEventListener("click", toggleMic);
  dom.toggleCamBtn.addEventListener("click", toggleCam);
  dom.shareScreenBtn.addEventListener("click", toggleScreenShare);

  dom.toggleDrawerBtn.addEventListener("click", () => {
    const hidden = !dom.labDrawer.hidden;
    dom.labDrawer.hidden = hidden;
    dom.toggleDrawerBtn.classList.toggle("is-active", !hidden);
  });

  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const targetTab = btn.dataset.tab;
      document.querySelectorAll(".tab-btn").forEach((b) => {
        const active = b.dataset.tab === targetTab;
        b.classList.toggle("is-active", active);
        b.setAttribute("aria-selected", String(active));
      });
      document.querySelectorAll(".tab-panel").forEach((panel) => {
        const active = panel.id === `tab-${targetTab}`;
        panel.hidden = !active;
        panel.classList.toggle("is-active", active);
      });
    });
  });

  dom.chatForm.addEventListener("submit", (e) => {
    e.preventDefault();
    const text = dom.chatInput.value.trim();
    if (!text) return;
    dom.chatInput.value = "";

    let sentViaDc = false;
    for (const entry of state.peers.values()) {
      if (entry.dataChannel && entry.dataChannel.readyState === "open") {
        entry.dataChannel.send(JSON.stringify({ type: "chat", text }));
        sentViaDc = true;
      }
    }

    if (!sentViaDc && state.inCall) {
      sendSignal({ type: "chat", text });
    }
    appendChatMessage(state.name || dom.nameInput.value.trim() || "You", text, true, sentViaDc ? "P2P" : "WS");
  });

  dom.clearLogsBtn.addEventListener("click", () => {
    dom.eventLog.innerHTML = "";
  });

  // Init defaults from URL
  const params = new URLSearchParams(location.search);
  dom.roomInput.value = params.get("room") || "lab-room";
  dom.nameInput.value = params.get("name") || `User-${Math.floor(100 + Math.random() * 900)}`;

  populateDevices();
  updateLocalIndicators();
  logEvent("WebRTC Lab initialized. Click 'Start Preview' or 'Join Call'.");
})();
