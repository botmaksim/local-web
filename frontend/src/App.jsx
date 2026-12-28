import { useState, useEffect, useCallback, useRef } from 'react';
import './index.css';

// In dev mode Vite proxies /__smartproxy_api → localhost:9091 (see vite.config.js)
const API_URL = '/__smartproxy_api/devices';
const INITIAL_DRAG_STATE = {
  isDragging: false,
  pointerId: null,
  startX: 0,
  startY: 0,
  cardId: null,
  dragIndex: null,
  slotRects: [],
};

function App() {
  const [devices, setDevices] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [toast, setToast] = useState(null);
  const [loggingOut, setLoggingOut] = useState(false);
  const [initialLoad, setInitialLoad] = useState(true);
  const [teamLogoutUrl, setTeamLogoutUrl] = useState(null);

  // Add-form state
  const [name, setName] = useState('');
  const [ip, setIp] = useState('');
  const [protocol, setProtocol] = useState('http');
  const [adding, setAdding] = useState(false);

  // Edit state
  const [editingId, setEditingId] = useState(null);
  const [editName, setEditName] = useState('');
  const [editIp, setEditIp] = useState('');
  const [editProtocol, setEditProtocol] = useState('http');
  const [savingEdit, setSavingEdit] = useState(false);

  // Drag & Drop state
  const [draggedId, setDraggedId] = useState(null);
  const [hoverIndex, setHoverIndex] = useState(null);
  const [dragTranslate, setDragTranslate] = useState({ x: 0, y: 0 });
  const [isDropping, setIsDropping] = useState(false);
  const [isSettling, setIsSettling] = useState(false);

  const cardRefs = useRef(new Map());
  const dragRef = useRef({ ...INITIAL_DRAG_STATE });
  const hoverIndexRef = useRef(null);
  hoverIndexRef.current = hoverIndex;
  const devicesRef = useRef(devices);
  devicesRef.current = devices;

  const toastTimerRef = useRef(null);
  const dropTimerRef = useRef(null);
  const settleTimerRef = useRef(null);
  const dragCleanupRef = useRef(null);

  // ─── Fetch ───────────────────────────────────────────────────────────────
  const fetchDevices = useCallback(async () => {
    try {
      const res = await fetch(API_URL);
      if (!res.ok) throw new Error(`Server error ${res.status}`);
      setDevices(await res.json());
      setError(null);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchDevices();
    fetch('/__smartproxy_api/auth')
      .then(res => (res.ok ? res.json() : null))
      .then(data => {
        if (data && data.teamLogoutUrl) {
          setTeamLogoutUrl(data.teamLogoutUrl);
        }
      })
      .catch(() => {});
  }, [fetchDevices]);

  useEffect(() => {
    if (!loading) {
      const t = setTimeout(() => setInitialLoad(false), 800);
      return () => clearTimeout(t);
    }
  }, [loading]);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
      if (dropTimerRef.current) clearTimeout(dropTimerRef.current);
      if (settleTimerRef.current) clearTimeout(settleTimerRef.current);
      if (dragCleanupRef.current) dragCleanupRef.current();
    };
  }, []);

  const showToast = useCallback((message) => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    setToast(message);
    toastTimerRef.current = setTimeout(() => {
      setToast(null);
      toastTimerRef.current = null;
    }, 3000);
  }, []);

  // ─── Add ─────────────────────────────────────────────────────────────────
  const handleAdd = async (e) => {
    e.preventDefault();
    if (!name.trim() || !ip.trim()) {
      setError('Заполните имя и IP-адрес устройства');
      return;
    }
    setAdding(true);
    try {
      const res = await fetch(API_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: name.trim(), ip: ip.trim(), protocol }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || `Server error ${res.status}`);
      }
      setName('');
      setIp('');
      setProtocol('http');
      setError(null);
      await fetchDevices();
    } catch (err) {
      setError(err.message);
    } finally {
      setAdding(false);
    }
  };

  // ─── Delete ──────────────────────────────────────────────────────────────
  const handleDelete = async (id, deviceName) => {
    if (!window.confirm(`Удалить устройство «${deviceName}»?`)) return;
    try {
      const res = await fetch(`${API_URL}/${id}`, { method: 'DELETE' });
      if (!res.ok) throw new Error(`Server error ${res.status}`);
      if (editingId === id) setEditingId(null);
      await fetchDevices();
    } catch (err) {
      setError(err.message);
    }
  };

  const handleClearCookies = async (dev) => {
    try {
      const res = await fetch(`${API_URL}/${dev.id}/clear-cookies`, { method: 'POST' });
      if (!res.ok) throw new Error(`Server error ${res.status}`);
      showToast('Куки устройства очищены 🍪');
    } catch (err) {
      setError(err.message);
    }
  };

  const handleClearLocalStorage = () => {
    try {
      window.localStorage.clear();
      window.sessionStorage.clear();
      showToast('Хранилище браузера очищено 🧹');
    } catch (err) {
      setError('Не удалось очистить хранилище: ' + err.message);
    }
  };

  const handleLogout = async () => {
    setLoggingOut(true);

    // Open popup synchronously inside the click gesture to bypass popup blockers
    const popup = window.open('about:blank', 'logoutPopup', 'width=400,height=400');
    if (popup) {
      try {
        popup.document.write('<h3 style="font-family:sans-serif; text-align:center; margin-top:50px;">Logging out from Cloudflare Access...</h3>');
      } catch { /* ignore cross-origin/opener restrictions */ }
    }

    let logoutData = null;
    try {
      const res = await fetch('/__smartproxy_api/logout', { method: 'POST' });
      if (res.ok) {
        logoutData = await res.json().catch(() => null);
      }
    } catch (err) {
      console.error('Logout error:', err);
    }

    try {
      const cookies = document.cookie.split(';');
      for (const cookie of cookies) {
        const eqPos = cookie.indexOf('=');
        const cookieName = eqPos > -1 ? cookie.substring(0, eqPos).trim() : cookie.trim();
        if (cookieName) {
          document.cookie = `${cookieName}=;expires=Thu, 01 Jan 1970 00:00:00 GMT;path=/`;
          document.cookie = `${cookieName}=;expires=Thu, 01 Jan 1970 00:00:00 GMT;path=/;domain=${window.location.hostname}`;
        }
      }
      window.localStorage.clear();
      window.sessionStorage.clear();
    } catch (err) {
      console.error('Storage clear error:', err);
    }

    try {
      await fetch('/cdn-cgi/access/logout', { method: 'GET', credentials: 'include' }).catch(() => {});
    } catch { /* ignore */ }

    const resolvedTeamLogout = logoutData?.teamLogoutUrl || teamLogoutUrl;
    const finalTarget = '/';

    if (resolvedTeamLogout) {
      if (popup) {
        try {
          popup.location.href = resolvedTeamLogout;
        } catch { /* ignore */ }
        setTimeout(() => {
          try {
            if (!popup.closed) popup.close();
          } catch { /* ignore */ }
          window.location.href = finalTarget;
        }, 1500);
      } else {
        window.location.href = `${resolvedTeamLogout}?returnTo=${encodeURIComponent(window.location.origin + finalTarget)}`;
      }
    } else {
      if (popup) {
        try { popup.close(); } catch { /* ignore */ }
      }
      window.location.href = `/cdn-cgi/access/logout?returnTo=${encodeURIComponent(window.location.origin + finalTarget)}`;
    }
  };

  // ─── Edit ─────────────────────────────────────────────────────────────────
  const startEdit = (dev) => {
    setEditingId(dev.id);
    setEditName(dev.name);
    setEditIp(dev.ip);
    setEditProtocol(dev.protocol || 'http');
  };

  const cancelEdit = () => setEditingId(null);

  const saveEdit = async (id) => {
    if (savingEdit) return;
    if (!editName.trim() || !editIp.trim()) {
      setError('Заполните имя и IP-адрес устройства');
      return;
    }
    setSavingEdit(true);
    try {
      const res = await fetch(`${API_URL}/${id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: editName.trim(), ip: editIp.trim(), protocol: editProtocol }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || `Server error ${res.status}`);
      }
      setEditingId(null);
      setError(null);
      await fetchDevices();
    } catch (err) {
      setError(err.message);
    } finally {
      setSavingEdit(false);
    }
  };

  // ─── Drag & Drop (Pointer & Touch Friendly) ──────────────────────────────
  const resetDragState = useCallback(() => {
    dragRef.current = { ...INITIAL_DRAG_STATE };
    setDraggedId(null);
    setHoverIndex(null);
    setDragTranslate({ x: 0, y: 0 });
  }, []);

  const handlePointerDown = (e, id, index) => {
    if (isDropping || dragRef.current.pointerId !== null) return;
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    if (e.target.closest('button, a, input, select')) return;

    const rects = devicesRef.current.map(d => {
      const el = cardRefs.current.get(d.id);
      if (!el) return { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 };
      const r = el.getBoundingClientRect();
      return {
        id: d.id,
        left: r.left,
        top: r.top,
        width: r.width,
        height: r.height,
        right: r.right,
        bottom: r.bottom,
      };
    });

    dragRef.current = {
      isDragging: false,
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      cardId: id,
      dragIndex: index,
      slotRects: rects,
    };

    const handlePointerMove = (moveEvent) => {
      if (moveEvent.pointerId !== dragRef.current.pointerId) return;

      const deltaX = moveEvent.clientX - dragRef.current.startX;
      const deltaY = moveEvent.clientY - dragRef.current.startY;

      if (!dragRef.current.isDragging) {
        if (Math.hypot(deltaX, deltaY) < 6) return;
        dragRef.current.isDragging = true;
        setDraggedId(dragRef.current.cardId);
        setHoverIndex(dragRef.current.dragIndex);
      }

      setDragTranslate({ x: deltaX, y: deltaY });

      const { slotRects, dragIndex } = dragRef.current;
      if (!slotRects || slotRects.length === 0) return;

      let closestIdx = dragIndex;
      let minDistance = Infinity;

      for (let i = 0; i < slotRects.length; i++) {
        const r = slotRects[i];
        if (
          moveEvent.clientX >= r.left &&
          moveEvent.clientX <= r.right &&
          moveEvent.clientY >= r.top &&
          moveEvent.clientY <= r.bottom
        ) {
          closestIdx = i;
          break;
        }
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        const dist = Math.hypot(moveEvent.clientX - cx, moveEvent.clientY - cy);
        if (dist < minDistance) {
          minDistance = dist;
          closestIdx = i;
        }
      }

      setHoverIndex(closestIdx);
    };

    const cleanupListeners = () => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
      window.removeEventListener('pointercancel', handlePointerUp);
      dragCleanupRef.current = null;
    };

    const handlePointerUp = (upEvent) => {
      if (upEvent.pointerId !== dragRef.current.pointerId) return;

      cleanupListeners();

      const wasDragging = dragRef.current.isDragging;
      const fromIdx = dragRef.current.dragIndex;
      const toIdx = hoverIndexRef.current;

      dragRef.current.pointerId = null;

      if (wasDragging && fromIdx !== null) {
        setIsDropping(true);
        const finalIdx = toIdx !== null ? toIdx : fromIdx;
        const fromRect = dragRef.current.slotRects[fromIdx];
        const toRect = dragRef.current.slotRects[finalIdx];

        if (fromRect && toRect) {
          setDragTranslate({
            x: toRect.left - fromRect.left,
            y: toRect.top - fromRect.top,
          });
        }

        dropTimerRef.current = setTimeout(() => {
          dropTimerRef.current = null;
          if (toIdx !== null && fromIdx !== toIdx) {
            const currentList = [...devicesRef.current];
            const [movedItem] = currentList.splice(fromIdx, 1);
            currentList.splice(toIdx, 0, movedItem);

            setDevices(currentList);

            fetch(`${API_URL}/reorder`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(currentList.map(d => d.id)),
            }).catch(err => {
              setError('Failed to save order: ' + err.message);
            });
          }

          resetDragState();
          setIsDropping(false);
          setIsSettling(true);
          settleTimerRef.current = setTimeout(() => {
            settleTimerRef.current = null;
            setIsSettling(false);
          }, 50);
        }, 250);
      } else {
        resetDragState();
      }
    };

    dragCleanupRef.current = cleanupListeners;
    window.addEventListener('pointermove', handlePointerMove, { passive: false });
    window.addEventListener('pointerup', handlePointerUp);
    window.addEventListener('pointercancel', handlePointerUp);
  };

  // ─── Render ───────────────────────────────────────────────────────────────
  return (
    <div className="dashboard">
      <div className="dashboard-top-bar">
        <button
          type="button"
          onClick={handleLogout}
          className="btn-logout"
          disabled={loggingOut}
          title="Выйти из аккаунта (удалить токен авторизации Cloudflare Access)"
        >
          {loggingOut ? (
            <span className="spinner small" />
          ) : (
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
              <polyline points="16 17 21 12 16 7" />
              <line x1="21" y1="12" x2="9" y2="12" />
            </svg>
          )}
          <span>{loggingOut ? 'Выход…' : 'Выход'}</span>
        </button>
      </div>

      <header>
        <h1>Smart Proxy</h1>
        <button
          type="button"
          onClick={handleClearLocalStorage}
          className="btn-clear-storage"
          title="Очистить локальное хранилище браузера"
        >
          🧹 Очистить хранилище
        </button>
      </header>

      {error && (
        <div className="error-banner" role="alert">
          ⚠️ {error}
          <button type="button" className="error-close" onClick={() => setError(null)} aria-label="Закрыть">✕</button>
        </div>
      )}

      <div role="region" aria-label="Уведомления" aria-live="polite">
        {toast && (
          <div className="toast-notification" role="status">
            {toast}
          </div>
        )}
      </div>

      {/* ── Add form ── */}
      <form className="add-form" onSubmit={handleAdd} noValidate>
        <input
          id="input-name"
          type="text"
          placeholder="Имя устройства (напр. Роутер)"
          aria-label="Имя устройства"
          value={name}
          onChange={e => setName(e.target.value)}
          required
          disabled={adding}
        />
        <div className="ip-row">
          <select
            id="input-protocol"
            value={protocol}
            onChange={e => setProtocol(e.target.value)}
            className="protocol-select"
            disabled={adding}
            aria-label="Протокол"
          >
            <option value="http">http</option>
            <option value="https">https</option>
          </select>
          <input
            id="input-ip"
            type="text"
            placeholder="192.168.1.1 или 192.168.1.1:8080"
            aria-label="IPv4 адрес устройства"
            value={ip}
            onChange={e => setIp(e.target.value)}
            pattern="^(?:[0-9]{1,3}\.){3}[0-9]{1,3}(?::[0-9]{1,5})?$"
            title="IPv4 адрес, порт опционален"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            required
            disabled={adding}
          />
        </div>
        <button type="submit" className="btn-add" disabled={adding}>
          {adding ? <span className="spinner" /> : 'Добавить'}
        </button>
      </form>

      {/* ── Device grid ── */}
      {loading ? (
        <div className="loading-wrapper">
          <span className="spinner large" />
        </div>
      ) : (
        <div className={`grid ${isSettling ? 'settling' : ''}`}>
          {devices.map((dev, index) => {
            const targetUrl = `/${dev.ip}/`;
            const isBeingDragged = draggedId === dev.id;

            let cardStyle = {};
            if (isBeingDragged) {
              cardStyle = {
                transform: `translate3d(${dragTranslate.x}px, ${dragTranslate.y}px, 0) scale(${isDropping ? 1 : 1.03})`,
                zIndex: 100,
                opacity: 1,
                boxShadow: isDropping ? '0 8px 32px var(--shadow-color)' : '0 24px 50px rgba(0, 0, 0, 0.85), 0 0 30px rgba(170, 59, 255, 0.45)',
                borderColor: isDropping ? 'var(--card-border)' : 'var(--accent)',
                backgroundColor: isDropping ? 'var(--card-bg)' : 'var(--card-bg-solid)',
                transition: isDropping ? 'all 0.25s cubic-bezier(0.2, 0, 0, 1)' : 'none',
                pointerEvents: 'none',
              };
            } else if (draggedId && hoverIndex !== null && dragRef.current.dragIndex !== null) {
              const dragIdx = dragRef.current.dragIndex;
              const targetHover = hoverIndex;
              let targetSlot = index;

              if (targetHover > dragIdx && index > dragIdx && index <= targetHover) {
                targetSlot = index - 1;
              } else if (targetHover < dragIdx && index >= targetHover && index < dragIdx) {
                targetSlot = index + 1;
              }

              const { slotRects } = dragRef.current;
              if (slotRects && slotRects[index] && slotRects[targetSlot]) {
                const currentRect = slotRects[index];
                const targetRect = slotRects[targetSlot];
                const dx = targetRect.left - currentRect.left;
                const dy = targetRect.top - currentRect.top;
                if (dx !== 0 || dy !== 0) {
                  cardStyle = {
                    transform: `translate3d(${dx}px, ${dy}px, 0)`,
                    transition: 'transform 0.25s cubic-bezier(0.2, 0, 0, 1)',
                  };
                } else {
                  cardStyle = {
                    transition: 'transform 0.25s cubic-bezier(0.2, 0, 0, 1)',
                  };
                }
              }
            }

            if (editingId === dev.id) {
              return (
                <form
                  key={dev.id}
                  ref={el => { if (el) cardRefs.current.set(dev.id, el); else cardRefs.current.delete(dev.id); }}
                  className={`card edit-mode ${initialLoad ? 'animate-in' : ''}`}
                  onSubmit={(e) => { e.preventDefault(); saveEdit(dev.id); }}
                  onKeyDown={(e) => { if (e.key === 'Escape') cancelEdit(); }}
                  noValidate
                >
                  <input
                    type="text"
                    value={editName}
                    onChange={e => setEditName(e.target.value)}
                    className="edit-input"
                    placeholder="Имя устройства"
                    aria-label="Имя устройства"
                  />
                  <div className="ip-row">
                    <select
                      value={editProtocol}
                      onChange={e => setEditProtocol(e.target.value)}
                      className="protocol-select"
                      aria-label="Протокол"
                    >
                      <option value="http">http</option>
                      <option value="https">https</option>
                    </select>
                    <input
                      type="text"
                      value={editIp}
                      onChange={e => setEditIp(e.target.value)}
                      pattern="^(?:[0-9]{1,3}\.){3}[0-9]{1,3}(?::[0-9]{1,5})?$"
                      className="edit-input"
                      placeholder="192.168.1.1:8080"
                      aria-label="IP адрес"
                      autoCorrect="off"
                      autoCapitalize="none"
                      spellCheck={false}
                    />
                  </div>
                  <div className="card-actions">
                    <button type="submit" className="btn-open" disabled={savingEdit}>Сохранить</button>
                    <button type="button" onClick={cancelEdit} className="btn-del" disabled={savingEdit}>Отмена</button>
                  </div>
                </form>
              );
            }

            return (
              <div
                id={`card-${dev.id}`}
                key={dev.id}
                ref={el => { if (el) cardRefs.current.set(dev.id, el); else cardRefs.current.delete(dev.id); }}
                className={`card ${isBeingDragged && !isDropping ? 'dragging' : ''} ${isDropping && isBeingDragged ? 'dropping' : ''} ${initialLoad ? 'animate-in' : ''}`}
                style={cardStyle}
              >
                <div
                  className="card-header drag-handle"
                  onPointerDown={(e) => handlePointerDown(e, dev.id, index)}
                  title="Потяните для изменения порядка"
                >
                  <div className="card-title-group">
                    <span className="drag-grip" aria-hidden="true">⠿</span>
                    <h3>{dev.name}</h3>
                  </div>
                  <span className={`badge badge-${dev.protocol || 'http'}`}>
                    {dev.protocol || 'http'}
                  </span>
                </div>
                <p className="ip-text">{dev.ip}</p>
                <div className="card-actions">
                  <a href={targetUrl} target="_blank" rel="noopener noreferrer" className="btn-open">
                    Открыть
                  </a>
                  <button type="button" onClick={() => startEdit(dev)} className="btn-edit">Изменить</button>
                  <button type="button" onClick={() => handleDelete(dev.id, dev.name)} className="btn-del">Удалить</button>
                  <button type="button" onClick={() => handleClearCookies(dev)} className="btn-clear" title="Очистить куки этого устройства">Сброс куки</button>
                </div>
              </div>
            );
          })}

          {devices.length === 0 && (
            <p className="empty">Устройства не добавлены. Начните с добавления роутера!</p>
          )}
        </div>
      )}
    </div>
  );
}

export default App;
