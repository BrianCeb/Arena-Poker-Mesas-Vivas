import { useEffect, useState, useCallback } from "react";
import { api, setToken, setRefreshToken, setStoredUser, getStoredUser } from "./api";
import { socket } from "./socket";
import AdminPanel from "./AdminPanel";
import RegisterForm from "./RegisterForm";
import ForgotPasswordForm from "./ForgotPasswordForm";
import TournamentsView from "./TournamentsView";
import ProfileView from "./ProfileView";
import Turnstile from "./Turnstile";

interface Table {
  id: string;
  name: string;
  gameType: string;
  smallBlind: number;
  bigBlind: number;
  capacity: number;
  minPlayersToStart: number;
  status: "CERRADA" | "ABIERTA" | "SUSPENDIDA";
  stradleMode: "NO" | "OPCIONAL" | "OBLIGATORIO";
  stradleAmount: number | null;
  seated: number;
  waiting: number;
  waitingPresent: number;
}

interface MyEntry {
  id: string;
  tableId: string;
  status: "ANOTADO" | "PRESENTE" | "SENTADO";
  table: Table;
}

function tableStatusInfo(t: Table) {
  if (t.status !== "ABIERTA") return { label: "Cerrada", cls: "badge-closed" };
  if (t.seated >= t.capacity) return { label: "Completa", cls: "badge-full" };
  if (t.seated < t.minPlayersToStart) return { label: "Armando mesa", cls: "badge-starting" };
  return { label: "En juego", cls: "badge-open" };
}

// Ciegas + stradle en un solo renglón (sm / bb / str) en vez de un stat
// aparte — más compacto y es el formato que se usa en la jerga de mesa.
// En NO no se agrega el tercer valor.
function blindsText(t: Table): string {
  const base = `$${t.smallBlind} / $${t.bigBlind}`;
  if (t.stradleMode === "NO" || t.stradleAmount == null) return base;
  return `${base} / $${t.stradleAmount}`;
}

export default function App() {
  const [loggedIn, setLoggedIn] = useState(!!localStorage.getItem("accessToken"));
  const [currentUser, setCurrentUser] = useState<any>(getStoredUser());
  const [showAuth, setShowAuth] = useState<"login" | "register" | "forgot" | null>(null);
  const [publicTab, setPublicTab] = useState<"mesas" | "torneos">("mesas");
  const [theme, setTheme] = useState<string>(() => localStorage.getItem("theme") || "dark");

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    localStorage.setItem("theme", theme);
  }, [theme]);

  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [loginError, setLoginError] = useState("");
  const [loginCaptchaToken, setLoginCaptchaToken] = useState<string | null>(null);

  const [tables, setTables] = useState<Table[]>([]);
  const [myEntries, setMyEntries] = useState<MyEntry[]>([]);
  const [toast, setToast] = useState("");

  function showToast(msg: string) {
    setToast(msg);
    setTimeout(() => setToast(""), 2500);
  }

  const [showProfile, setShowProfile] = useState(false);

  function handleGoHome() {
    setShowProfile(false);
    setPublicTab("mesas");
  }

  const loadTables = useCallback(async () => {
    try {
      const data = await api.getTables();
      setTables(data);
    } catch (err) {
      console.error(err);
    }
  }, []);

  const loadMyEntries = useCallback(async () => {
    if (!loggedIn) {
      setMyEntries([]);
      return;
    }
    try {
      const data = await api.getMyEntries();
      setMyEntries(data);
    } catch (err) {
      // Si era un 401 por token vencido, api.ts ya intentó renovarlo solo
      // antes de llegar acá — si igual falló, el listener de
      // "auth:expired" se encarga de cerrar la sesión. Acá solo dejamos
      // la lista vacía para no mostrar datos viejos.
      setMyEntries([]);
    }
  }, [loggedIn]);

  useEffect(() => {
    // Las mesas son públicas, así que se cargan siempre, con o sin sesión.
    loadTables();
    loadMyEntries();
    const handleChange = () => {
      loadTables();
      loadMyEntries();
    };
    socket.on("tables:changed", handleChange);
    return () => {
      socket.off("tables:changed", handleChange);
    };
  }, [loadTables, loadMyEntries]);

  useEffect(() => {
    // Lo dispara api.ts cuando un 401 no se pudo resolver renovando el
    // access token (el refresh token también venció o fue revocado) —
    // ahí ya no queda otra que mandar al usuario de nuevo al login.
    function handleAuthExpired() {
      setCurrentUser(null);
      setLoggedIn(false);
      setMyEntries([]);
      showToast("Tu sesión venció. Iniciá sesión de nuevo.");
    }
    window.addEventListener("auth:expired", handleAuthExpired);
    return () => window.removeEventListener("auth:expired", handleAuthExpired);
  }, []);

  async function handleLogin(e: React.FormEvent) {
    e.preventDefault();
    setLoginError("");

    if (!loginCaptchaToken) {
      setLoginError("Completá la verificación anti-bots.");
      return;
    }

    try {
      const result = await api.login(email, password, loginCaptchaToken);
      setToken(result.accessToken);
      setRefreshToken(result.refreshToken);
      setStoredUser(result.user);
      setCurrentUser(result.user);
      setLoggedIn(true);
      setShowAuth(null);
      setEmail("");
      setPassword("");
      setLoginCaptchaToken(null);
    } catch (err: any) {
      setLoginError(err.message);
      // Token de Turnstile es de un solo uso — si el login falló, ya
      // quedó consumido o vencido, así que reseteamos para el reintento.
      setLoginCaptchaToken(null);
    }
  }

  async function handleLogout() {
    // Best-effort: si falla (por ejemplo, ya no hay conexión), igual
    // limpiamos la sesión local — no tiene sentido dejar al usuario
    // atrapado en la app por un error de red al desloguearse.
    try {
      await api.logout();
    } catch {
      // no-op
    }
    setToken(null);
    setRefreshToken(null);
    setStoredUser(null);
    setCurrentUser(null);
    setLoggedIn(false);
    setMyEntries([]);
  }

  async function handleJoin(tableId: string) {
    if (!loggedIn) {
      setShowAuth("login");
      return;
    }
    try {
      await api.joinTable(tableId);
      showToast("Te anotaste correctamente.");
      loadTables();
      loadMyEntries();
    } catch (err: any) {
      showToast(err.message);
    }
  }

  async function handleLeave(tableId: string) {
    try {
      await api.leaveList(tableId);
      showToast("Te retiraste de la lista.");
      loadTables();
      loadMyEntries();
    } catch (err: any) {
      showToast(err.message);
    }
  }

  const isStaff = loggedIn && currentUser?.roles?.length > 0;

  // ── Staff: entra directo al panel admin, sin vista de jugador ──
  if (isStaff) {
    return (
      <>
        <header>
          <div className="brand" onClick={handleGoHome}>
            <img className="brand-logo" src="/arena-poker-logo.png" alt="Arena Poker" />
            <span className="brand-sub">Panel Admin</span>
          </div>
          <div className="header-right">
            <button
              className="theme-toggle-btn"
              onClick={() => setTheme((t) => (t === "dark" ? "light" : "dark"))}
            >
              {theme === "dark" ? "☀️" : "🌙"}
            </button>
            <button className="logout-btn" onClick={() => setShowProfile(true)}>Mi perfil</button>
            <button className="logout-btn" onClick={handleLogout}>Cerrar sesión</button>
          </div>
        </header>
        {showProfile ? (
          <ProfileView
            onClose={() => setShowProfile(false)}
            onPasswordChanged={async () => {
              await handleLogout();
              setShowProfile(false);
              showToast("Contraseña actualizada. Iniciá sesión de nuevo.");
            }}
          />
        ) : (
          <AdminPanel />
        )}
        {toast && <div className="toast">{toast}</div>}
      </>
    );
  }

  // ── Overlay de login / registro / recuperar contraseña (se puede cerrar y seguir mirando) ──
  if (showAuth === "register") {
    return (
      <div className="login-screen">
        <RegisterForm
          onBackToLogin={() => setShowAuth("login")}
          onClose={() => setShowAuth(null)}
        />
      </div>
    );
  }

  if (showAuth === "forgot") {
    return (
      <div className="login-screen">
        <ForgotPasswordForm
          onBackToLogin={() => setShowAuth("login")}
          onClose={() => setShowAuth(null)}
        />
      </div>
    );
  }

  if (showAuth === "login") {
    return (
      <div className="login-screen">
        <form className="login-card" onSubmit={handleLogin}>
          <button type="button" className="auth-close-btn" onClick={() => setShowAuth(null)}>✕</button>
          <img className="login-logo" src="/arena-poker-logo.png" alt="Arena Poker" />
          <div className="login-subtitle">Mesas Vivas</div>
          {loginError && <div className="login-error">{loginError}</div>}
          <input
            className="login-input"
            type="email"
            placeholder="Email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            required
          />
          <input
            className="login-input"
            type="password"
            placeholder="Contraseña"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
          />
          <button
            type="button"
            className="link-button login-forgot-link"
            onClick={() => setShowAuth("forgot")}
          >
            ¿Olvidaste tu contraseña?
          </button>
          <Turnstile onToken={setLoginCaptchaToken} />
          <button className="login-btn" type="submit">Iniciar sesión</button>
          <button
            type="button"
            className="link-button"
            onClick={() => setShowAuth("register")}
          >
            ¿No tenés cuenta? Registrate
          </button>
        </form>
      </div>
    );
  }

  // ── Vista pública / jugador ──
  return (
    <>
      <header>
        <div className="brand" onClick={handleGoHome}>
          <img className="brand-logo" src="/arena-poker-logo.png" alt="Arena Poker" />
          <span className="brand-sub"></span>
        </div>
        <div className="header-right">
          <button
            className="theme-toggle-btn"
            onClick={() => setTheme((t) => (t === "dark" ? "light" : "dark"))}
          >
            {theme === "dark" ? "☀️" : "🌙"}
          </button>
          {loggedIn ? (
            <>
              <button className="logout-btn" onClick={() => setShowProfile(true)}>Mi perfil</button>
              <button className="logout-btn" onClick={handleLogout}>Cerrar sesión</button>
            </>
          ) : (
            <button className="login-btn-header" onClick={() => setShowAuth("login")}>
              Iniciar sesión
            </button>
          )}
        </div>
      </header>

      <div className="view-switch public-tabs">
        <button
          className={publicTab === "mesas" ? "active" : ""}
          onClick={() => setPublicTab("mesas")}
        >
          Mesas Vivas
        </button>
        <button
          className={publicTab === "torneos" ? "active" : ""}
          onClick={() => setPublicTab("torneos")}
        >
          Torneos
        </button>
      </div>

      {showProfile ? (
        <ProfileView
          onClose={() => setShowProfile(false)}
          onPasswordChanged={async () => {
            await handleLogout();
            setShowProfile(false);
            showToast("Contraseña actualizada. Iniciá sesión de nuevo.");
          }}
        />
      ) : publicTab === "torneos" ? (
        <TournamentsView />
      ) : (
        <main>
          {loggedIn && (
            <>
              <div className="section-title">Tus inscripciones</div>
              {myEntries.length > 0 ? (
                <div className="my-entries">
                  {myEntries.map((entry) => (
                    <div className="my-entry" key={entry.id}>
                      <div className="my-entry-title">
                        {entry.table.name} — ${entry.table.smallBlind} / ${entry.table.bigBlind}
                      </div>
                      <div className="my-entry-detail">
                        {entry.status === "SENTADO"
                          ? "Sentado en esta mesa"
                          : entry.status === "PRESENTE"
                            ? "Anotado, presente en el casino"
                            : "Anotado, en espera"}
                      </div>
                      {entry.status === "SENTADO" && (
                        <div className="my-entry-seated-note">
                          Estás jugando en esta mesa. Para dejarla, avisale al personal del casino.
                        </div>
                      )}
                      {/* El botón de retirarse vive ahora en la card de la
                          mesa, más abajo — acá solo mostramos el estado. */}
                    </div>
                  ))}
                </div>
              ) : (
                <div className="empty-state">No estás anotado en ninguna mesa.</div>
              )}
            </>
          )}

          <div className="section-title">Mesas</div>

          {/* Las mesas abren a las 14, pero anotarse esta habilitado a
              cualquier hora: no hay ninguna restriccion por horario, el
              aviso es informativo. La segunda linea explica por que las
              inscripciones desaparecen de "Tus inscripciones" sin que
              nadie las haya tocado (el cierre de jornada de las 06:00). */}
          <div className="horario-aviso">
            Las mesas abren a las <strong>14 hs</strong>. Podés anotarte a cualquier hora.
            <span className="horario-aviso-detalle">
              La lista se vacía todos los días a las 06:00, cuando cierra el casino.
            </span>
          </div>

          {tables.map((t) => {
            const status = tableStatusInfo(t);
            const pct = Math.round((t.seated / t.capacity) * 100);
            const myEntryHere = myEntries.find((e) => e.tableId === t.id);
            const canJoin = t.status === "ABIERTA" && !myEntryHere;
            // Desglose: cuántos están anotados pero todavía no llegaron
            // vs. cuántos ya están presentes en el casino.
            const waitingOnly = t.waiting - t.waitingPresent;
            return (
              <div className="table-card" key={t.id}>
                <div className="table-card-top">
                  <div>
                    <div className="table-name">{t.name}</div>
                    <div className="table-game">{t.gameType}</div>
                  </div>
                  <div className={`badge ${status.cls}`}>{status.label}</div>
                </div>
                <div className="blinds-row">
                  <div className="stat">
                    <div className="stat-label">Ciegas</div>
                    <div className="stat-value">{blindsText(t)}</div>
                  </div>
                </div>
                <div className="occupancy-row">
                  <div className="occupancy-bar">
                    <div className="occupancy-fill" style={{ width: `${pct}%` }} />
                  </div>
                  <div className="occupancy-text">{t.seated} / {t.capacity} sentados</div>
                </div>
                {waitingOnly > 0 && (
                  <div className="waiting-text">
                    {waitingOnly} anotado{waitingOnly === 1 ? "" : "s"}
                  </div>
                )}
                {t.waitingPresent > 0 && (
                  <div className="waiting-text waiting-text-presente">
                    {t.waitingPresent} presente{t.waitingPresent === 1 ? "" : "s"} en el casino
                  </div>
                )}
                {!loggedIn ? (
                  <button className="btn-join" onClick={() => handleJoin(t.id)}>
                    Iniciar sesión para anotarse
                  </button>
                ) : myEntryHere ? (
                  myEntryHere.status === "SENTADO" ? (
                    <button className="btn-join" disabled>
                      Ya estás sentado acá
                    </button>
                  ) : (
                    <button className="btn-leave btn-leave-card" onClick={() => handleLeave(t.id)}>
                      Retirarme de la lista
                    </button>
                  )
                ) : (
                  <button
                    className="btn-join"
                    disabled={!canJoin}
                    onClick={() => handleJoin(t.id)}
                  >
                    {t.status !== "ABIERTA" ? "Mesa cerrada" : "Anotarse en lista"}
                  </button>
                )}
              </div>
            );
          })}
        </main>
      )}

      {toast && <div className="toast">{toast}</div>}
    </>
  );
}