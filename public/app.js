const socket = io();
const $ = (id) => document.getElementById(id);

const MAX_MB = 100;
let me = '';
let pending = null;        
let typingTimer = null;
const typers = new Set();

const token = (() => {
  try {
    let t = sessionStorage.getItem('chat-token');
    if (!t) {
      t = Array.from(crypto.getRandomValues ? crypto.getRandomValues(new Uint8Array(16)) : [], (b) => b.toString(16).padStart(2, '0')).join('')
        || Math.random().toString(36).slice(2) + Date.now().toString(36);
      sessionStorage.setItem('chat-token', t);
    }
    return t;
  } catch { return Math.random().toString(36).slice(2) + Date.now().toString(36); }
})();

$('join-form').addEventListener('submit', (e) => {
  e.preventDefault();
  socket.emit('join', { name: $('name').value, token }, (res) => {
    if (!res.ok) { $('join-error').textContent = res.error; return; }
    me = res.username;
    $('join').classList.add('hidden');
    $('app').classList.remove('hidden');
    res.history.forEach(addMessage);
    $('text').focus();
  });
});

socket.on('connect', () => {
  if (!me) return;
  socket.emit('join', { name: me, token }, (res) => {
    if (!res || !res.ok) {
      me = '';
      $('app').classList.add('hidden');
      $('join').classList.remove('hidden');
      $('join-error').textContent = (res && res.error) || 'Connection lost. Please join again.';
    }
  });
});

function addMessage(m) {
  const box = document.createElement('div');
  box.className = 'msg' + (m.user === me ? ' me' : '') + (m.text ? ' has-text' : '');

  const meta = document.createElement('div');
  meta.className = 'meta';
  const t = new Date(m.time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  meta.textContent = `${m.user} · ${t}`;
  box.appendChild(meta);

  if (m.text) {
    const p = document.createElement('div');
    p.className = 'text';
    p.textContent = m.text;
    box.appendChild(p);
  }

  if (m.media) {
    if (m.media.type === 'video') {
      const v = document.createElement('video');
      v.src = m.media.url;
      v.controls = true;
      v.preload = 'metadata';
      v.playsInline = true;
      box.appendChild(v);
    } else if (m.media.type === 'audio') {
      const audio = document.createElement('audio');
      audio.controls = true;
      audio.preload = 'metadata';

      // FIXED: Safe duration check - skip the risky hack for WAV files
      audio.addEventListener('loadedmetadata', () => {
        if ((audio.duration === Infinity || isNaN(audio.duration)) && !m.media.url.endsWith('.wav')) {
          audio.currentTime = 1e101;
          const reset = () => {
            audio.removeEventListener('timeupdate', reset);
            audio.currentTime = 0;
          };
          audio.addEventListener('timeupdate', reset);
        }
      });

      audio.addEventListener('error', () => {
        console.warn('Audio failed to load', m.media.url, audio.error);
        const note = document.createElement('div');
        note.className = 'meta';
        note.textContent = "This browser can't play this voice note. ";
        const link = document.createElement('a');
        link.href = m.media.url;
        link.textContent = 'Download it';
        link.target = '_blank';
        link.style.color = 'inherit';
        note.appendChild(link);
        box.appendChild(note);
      });

      // FIXED: Cache-buster for sender to prevent browser caching broken upload
      const cacheBuster = m.user === me ? `?t=${m.id}` : '';
      audio.src = m.media.url + cacheBuster;
      
      box.appendChild(audio);
    } else {
      const img = document.createElement('img');
      img.src = m.media.url;
      img.loading = 'lazy';
      img.alt = 'shared photo';
      img.addEventListener('click', () => openLightbox(m.media.url));
      box.appendChild(img);
    }
  }
  appendAndScroll(box, m.media && m.media.type === 'image' ? m.media.url : null);
}

function appendAndScroll(el, imgUrl) {
  const list = $('messages');
  const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 120;
  list.appendChild(el);
  const toBottom = () => { list.scrollTop = list.scrollHeight; };
  if (nearBottom) {
    toBottom();
    const img = el.querySelector('img');
    if (img && !img.complete) img.addEventListener('load', toBottom);
  }
}

function openLightbox(url) {
  const lb = document.createElement('div');
  lb.className = 'lightbox';
  lb.innerHTML = '<img>';
  lb.querySelector('img').src = url;
  lb.addEventListener('click', () => lb.remove());
  document.body.appendChild(lb);
}

socket.on('message', addMessage);

socket.on('system', (text) => {
  const el = document.createElement('div');
  el.className = 'system';
  el.textContent = text;
  appendAndScroll(el);
});

socket.on('users', (list) => {
  $('online').textContent = `${list.length} online: ${list.join(', ')}`;
});

socket.on('typing', ({ user, isTyping }) => {
  isTyping ? typers.add(user) : typers.delete(user);
  const names = [...typers];
  $('typing').textContent = names.length
    ? `${names.join(', ')} ${names.length > 1 ? 'are' : 'is'} typing…`
    : '';
});

$('text').addEventListener('input', () => {
  socket.emit('typing', true);
  clearTimeout(typingTimer);
  typingTimer = setTimeout(() => socket.emit('typing', false), 1500);
});

$('file').addEventListener('change', (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (file) startUpload(file);
});

$('preview-cancel').addEventListener('click', clearPending);

$('text').addEventListener('paste', (e) => {
  const item = [...(e.clipboardData?.items || [])].find((i) => i.kind === 'file');
  if (item) startUpload(item.getAsFile());
});

function clearPending() {
  if (pending && pending.xhr) pending.xhr.abort();
  pending = null;
  $('preview').classList.add('hidden');
  $('preview-thumb').innerHTML = '';
  $('bar-fill').style.width = '0';
  $('send').disabled = false;
}

function startUpload(file) {
  if (!/^(image|video|audio)\//.test(file.type)) {
    return alert('Please choose a photo, video, or audio file.');
  }
  if (file.size > MAX_MB * 1024 * 1024) {
    return alert(`File too large (max ${MAX_MB} MB).`);
  }
  
  clearPending();
  const localUrl = URL.createObjectURL(file);
  
  if (file.type.startsWith('audio/')) {
    const icon = document.createElement('div');
    icon.textContent = '🎤';
    icon.style.fontSize = '24px';
    icon.style.display = 'grid';
    icon.style.placeItems = 'center';
    icon.style.width = '48px';
    icon.style.height = '48px';
    icon.style.background = '#e3e7ed';
    icon.style.borderRadius = '8px';
    $('preview-thumb').appendChild(icon);
  } else {
    const thumb = document.createElement(file.type.startsWith('video/') ? 'video' : 'img');
    thumb.src = localUrl;
    if (thumb.tagName === 'VIDEO') thumb.muted = true;
    $('preview-thumb').appendChild(thumb);
  }

  $('preview-name').textContent = file.name || 'pasted file';
  $('preview').classList.remove('hidden');

  const xhr = new XMLHttpRequest();
  pending = { file, uploaded: null, xhr };
  $('send').disabled = true;

  const form = new FormData();
  form.append('media', file, file.name || 'pasted-file');

  xhr.open('POST', '/upload');
  xhr.upload.onprogress = (ev) => {
    if (ev.lengthComputable) $('bar-fill').style.width = (ev.loaded / ev.total) * 100 + '%';
  };
  xhr.onload = () => {
    let res = {};
    try { res = JSON.parse(xhr.responseText); } catch {}
    if (xhr.status === 200 && res.url) {
      pending.uploaded = res;
      $('bar-fill').style.width = '100%';
      $('send').disabled = false;
    } else {
      alert(res.error || 'Upload failed');
      clearPending();
    }
  };
  xhr.onerror = () => { alert('Upload failed (network error)'); clearPending(); };
  xhr.send(form);
}

$('composer').addEventListener('submit', (e) => {
  e.preventDefault();
  const text = $('text').value.trim();
  const media = pending && pending.uploaded ? pending.uploaded : null;
  if (!text && !media) return;
  socket.emit('message', { text, media });
  socket.emit('typing', false);
  $('text').value = '';
  clearPending();
});

function decodeAudio(ctx, buf) {
  return new Promise((resolve, reject) => {
    const p = ctx.decodeAudioData(buf, resolve, reject);
    if (p && p.catch) p.catch(reject);
  });
}

async function toWav(file) {
  const Ctx = window.AudioContext || window.webkitAudioContext;
  const Off = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  if (!Ctx || !Off) throw new Error('Web Audio not supported');
  const ctx = new Ctx();
  try {
    const decoded = await decodeAudio(ctx, await file.arrayBuffer());
    const rate = 16000;
    const seconds = decoded.length / decoded.sampleRate;
    const frames = Math.max(1, Math.ceil(seconds * rate));

    const off = new Off(1, frames, rate); 
    const src = off.createBufferSource();
    src.buffer = decoded;
    src.connect(off.destination);
    src.start();
    const rendered = await off.startRendering();
    const pcm = rendered.getChannelData(0);
    if (!pcm.length) throw new Error('Empty recording');

    const view = new DataView(new ArrayBuffer(44 + pcm.length * 2));
    const str = (o, s) => { for (let i = 0; i < s.length; i++) view.setUint8(o + i, s.charCodeAt(i)); };
    str(0, 'RIFF'); view.setUint32(4, 36 + pcm.length * 2, true); str(8, 'WAVE');
    str(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
    view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true);
    view.setUint16(32, 2, true); view.setUint16(34, 16, true);
    str(36, 'data'); view.setUint32(40, pcm.length * 2, true);
    for (let i = 0; i < pcm.length; i++) {
      const s = Math.max(-1, Math.min(1, pcm[i]));
      view.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    }
    return new File([view], 'voice-note.wav', { type: 'audio/wav' });
  } finally {
    ctx.close().catch(() => {});
  }
}

const micBtn = $('mic-btn');
const MAX_RECORD_SECONDS = 300;
let rec = null;
let recTimer = null;

function micError(err) {
  switch (err && err.name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return 'Microphone access was blocked. Allow the microphone for this site in your browser settings.';
    case 'NotFoundError':
    case 'OverconstrainedError':
      return 'No microphone was found on this device.';
    case 'NotReadableError':
    case 'AbortError':
      return 'The microphone is busy (another app may be using it).';
    default:
      return 'Could not start recording: ' + ((err && err.message) || 'unknown error');
  }
}

function setRecordingUI(on, seconds = 0) {
  if (on) {
    const m = Math.floor(seconds / 60), s = String(seconds % 60).padStart(2, '0');
    micBtn.textContent = `⏹ ${m}:${s}`;
    micBtn.style.background = '#ffcccc';
    micBtn.style.width = 'auto';
    micBtn.style.padding = '0 10px';
    micBtn.title = 'Recording… click to stop';
  } else {
    micBtn.textContent = '🎤';
    micBtn.style.background = '';
    micBtn.style.width = '';
    micBtn.style.padding = '';
    micBtn.title = 'Record Voice Note';
  }
}

function stopRecording() {
  if (rec && rec.state === 'recording') rec.stop();
}

micBtn.addEventListener('click', async () => {
  if (rec && rec.state === 'recording') { stopRecording(); return; }

  if (!window.isSecureContext) {
    alert('Browsers only allow the microphone on a secure page (https:// or localhost).\n' +
          'You opened this page over plain http, so voice notes are blocked. Open the https:// link instead.');
    return;
  }
  if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
    alert('This browser does not support voice recording.');
    return;
  }

  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
  } catch (err) {
    console.error(err);
    alert(micError(err));
    return;
  }

  const mimeType = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/mp4']
    .find((t) => MediaRecorder.isTypeSupported(t)) || '';
  const chunks = [];
  let recorder;
  try {
    recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
  } catch (err) {
    stream.getTracks().forEach((t) => t.stop());
    alert(micError(err));
    return;
  }
  rec = recorder;

  const releaseMic = () => {
    clearInterval(recTimer);
    stream.getTracks().forEach((t) => t.stop());
    setRecordingUI(false);
    if (rec === recorder) rec = null;
  };

  recorder.ondataavailable = (e) => { if (e.data && e.data.size > 0) chunks.push(e.data); };

  recorder.onerror = (e) => {
    releaseMic();
    alert('Recording failed: ' + ((e.error && e.error.message) || 'unknown error'));
  };

  recorder.onstop = async () => {
    releaseMic();
    const baseMime = (recorder.mimeType || mimeType || 'audio/webm').split(';')[0];
    const ext = { 'audio/webm': 'weba', 'audio/ogg': 'ogg', 'audio/mp4': 'm4a' }[baseMime] || 'weba';
    const blob = new Blob(chunks, { type: baseMime });
    if (blob.size === 0) {
      alert('Nothing was recorded. Check that your microphone is working.');
      return;
    }
    const raw = new File([blob], `voice-note.${ext}`, { type: baseMime });

    micBtn.disabled = true;
    try {
      let toSend = raw;
      try { toSend = await toWav(raw); } catch (err) { console.warn('WAV conversion failed', err); }
      startUpload(toSend);
    } finally {
      micBtn.disabled = false;
    }
  };

  recorder.start();
  const startedAt = Date.now();
  setRecordingUI(true, 0);
  recTimer = setInterval(() => {
    const secs = Math.floor((Date.now() - startedAt) / 1000);
    setRecordingUI(true, secs);
    if (secs >= MAX_RECORD_SECONDS) stopRecording();
  }, 250);
});