/**
 * VPRQ Service Chat Messaging Module
 * -------------------------------------------------------------------------
 * Handles real-time per-service chat messaging using Cloud Firestore
 * (`service_chats` collection). No mock data is used — all messages are
 * fetched from and persisted to the backend.
 */

import { initializeApp, getApps } from "https://www.gstatic.com/firebasejs/11.6.1/firebase-app.js";
import {
    getAuth,
    signInAnonymously
} from "https://www.gstatic.com/firebasejs/11.6.1/firebase-auth.js";
import {
    getFirestore,
    collection,
    query,
    where,
    addDoc,
    onSnapshot,
    serverTimestamp
} from "https://www.gstatic.com/firebasejs/11.6.1/firebase-firestore.js";

const SERVICE_CHATS_COLLECTION = "service_chats";
const USER_PROFILE_STORAGE_KEY = "vprq_logged_in_user_v2";
const GENERAL_STATE_BACKUP_KEY = "vprq_general_state_backup_v1";

let activeChatServiceId = null;
let unsubscribeServiceChat = null;
let chatDbInstance = null;
let chatAuthInstance = null;
let chatAuthReadyPromise = null;

/**
 * Resolve Firebase app, Auth, and Firestore instance from config.js / index.html.
 */
async function ensureChatBackendReady() {
    if (chatDbInstance && chatAuthInstance?.currentUser) {
        return chatDbInstance;
    }

    let app = getApps()[0] || null;
    if (!app) {
        const rawConfig = window.APP_FIREBASE_CONFIG || window.firebaseConfig || {};
        if (!rawConfig.apiKey || !rawConfig.projectId) {
            return null;
        }
        app = initializeApp(rawConfig);
    }

    if (!chatDbInstance) {
        chatDbInstance = getFirestore(app);
    }
    if (!chatAuthInstance) {
        chatAuthInstance = getAuth(app);
    }

    if (!chatAuthInstance.currentUser) {
        if (!chatAuthReadyPromise) {
            chatAuthReadyPromise = signInAnonymously(chatAuthInstance)
                .catch((err) => {
                    console.warn("Service chat anonymous auth failed:", err);
                    return null;
                })
                .finally(() => {
                    chatAuthReadyPromise = null;
                });
        }
        await chatAuthReadyPromise;
    }

    return chatDbInstance;
}

function setChatStatus(text, isError = false) {
    const statusEl = document.getElementById("chat-notifications-status");
    if (statusEl) {
        statusEl.textContent = text;
        statusEl.className = isError
            ? "text-[10px] font-mono text-rose-500"
            : "text-[10px] font-mono text-emerald-500";
    }
}

/**
 * Read the currently logged-in musician profile from localStorage.
 */
function getCurrentChatUser() {
    try {
        const raw = localStorage.getItem(USER_PROFILE_STORAGE_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        return parsed && parsed.name ? parsed : null;
    } catch (err) {
        return null;
    }
}

/**
 * Read the active service object from the main app's cached state.
 */
function getServiceDetailsById(serviceId) {
    try {
        const raw = localStorage.getItem(GENERAL_STATE_BACKUP_KEY);
        if (!raw) return { event: null, members: [] };
        const parsed = JSON.parse(raw);
        const events = Array.isArray(parsed.events) ? parsed.events : [];
        const members = Array.isArray(parsed.members) ? parsed.members : [];
        const event = events.find((e) => e.id === serviceId) || events[0] || null;
        return { event, members };
    } catch (err) {
        return { event: null, members: [] };
    }
}

function escapeChatHtml(str) {
    if (!str) return "";
    return String(str)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#039;");
}

function getInitials(name) {
    if (!name) return "?";
    return name
        .split(" ")
        .map((n) => n[0])
        .join("")
        .substring(0, 2)
        .toUpperCase();
}

function formatChatTime(ts) {
    if (!ts) return "Just now";
    const date = typeof ts.toDate === "function" ? ts.toDate() : new Date(ts);
    if (isNaN(date.getTime())) return "";
    return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

/**
 * Render the rostered team members bar inside the drawer header.
 */
function renderRosteredMembersBar(event, allMembers) {
    const barEl = document.getElementById("service-chat-rostered-bar");
    const countEl = document.getElementById("service-chat-roster-count");
    if (!barEl || !countEl) return;

    if (!event || !Array.isArray(event.assignments)) {
        countEl.textContent = "0 members";
        barEl.innerHTML = `<span class="text-[11px] text-zinc-400 italic">No members rostered yet</span>`;
        return;
    }

    const memberMap = new Map(allMembers.map((m) => [m.id, m]));
    const uniqueRostered = [];
    const seenIds = new Set();

    event.assignments.forEach((asg) => {
        if (!asg.memberId || seenIds.has(asg.memberId)) return;
        const member = memberMap.get(asg.memberId);
        if (member) {
            seenIds.add(member.id);
            uniqueRostered.push({ member, slotLabel: asg.slotLabel });
        }
    });

    countEl.textContent = `${uniqueRostered.length} member${uniqueRostered.length === 1 ? "" : "s"}`;

    if (uniqueRostered.length === 0) {
        barEl.innerHTML = `<span class="text-[11px] text-zinc-400 italic">No members rostered yet</span>`;
        return;
    }

    barEl.innerHTML = uniqueRostered
        .map(
            ({ member, slotLabel }) => `
            <div title="${escapeChatHtml(member.name)} — ${escapeChatHtml(slotLabel)}" class="shrink-0 inline-flex items-center gap-1.5 pl-1 pr-2.5 py-1 rounded-full bg-zinc-100 dark:bg-studio-800 border border-zinc-200 dark:border-zinc-700 text-[11px]">
                <span class="w-5 h-5 rounded-full bg-gradient-to-br ${member.color || "from-indigo-500 to-purple-600"} text-white text-[9px] font-bold flex items-center justify-center">
                    ${getInitials(member.name)}
                </span>
                <span class="font-medium text-zinc-800 dark:text-zinc-200 max-w-[100px] truncate">${escapeChatHtml(member.name)}</span>
            </div>
        `
        )
        .join("");
}

/**
 * Render the empty state when there are no backend messages yet.
 */
function renderEmptyMessagesState() {
    const listEl = document.getElementById("service-chat-messages");
    if (!listEl) return;

    listEl.innerHTML = `
        <div class="h-full flex flex-col items-center justify-center text-center px-6 py-10 space-y-3">
            <div class="w-12 h-12 rounded-2xl bg-indigo-500/10 text-indigo-500 flex items-center justify-center">
                <i data-lucide="messages-square" class="w-6 h-6"></i>
            </div>
            <div class="space-y-1">
                <h4 class="text-sm font-bold text-zinc-800 dark:text-zinc-200">No messages for this service yet.</h4>
                <p class="text-xs text-zinc-500 dark:text-zinc-400 leading-relaxed">
                    Start a conversation with the rostered team about song keys, transitions, or soundcheck notes.
                </p>
            </div>
        </div>
    `;
    if (window.lucide) window.lucide.createIcons();
}

/**
 * Render real-time messages fetched from Firestore.
 */
function renderMessagesList(messages) {
    const listEl = document.getElementById("service-chat-messages");
    if (!listEl) return;

    if (!Array.isArray(messages) || messages.length === 0) {
        renderEmptyMessagesState();
        return;
    }

    const me = getCurrentChatUser();
    const myId = me?.memberId || "";

    listEl.innerHTML = messages
        .map((msg) => {
            const isMine = Boolean(myId && msg.senderId === myId);
            return `
                <div class="flex flex-col ${isMine ? "items-end" : "items-start"} gap-1">
                    <div class="flex items-center gap-1.5 text-[10px] text-zinc-500 dark:text-zinc-400 px-1">
                        <span class="font-semibold text-zinc-700 dark:text-zinc-300">${escapeChatHtml(msg.senderName || "Team Member")}</span>
                        <span class="font-mono">${formatChatTime(msg.createdAt)}</span>
                    </div>
                    <div class="max-w-[85%] px-3.5 py-2.5 rounded-2xl text-xs sm:text-sm leading-relaxed shadow-xs ${
                        isMine
                            ? "bg-indigo-600 text-white rounded-br-sm"
                            : "bg-white dark:bg-studio-850 text-zinc-900 dark:text-zinc-100 border border-zinc-200 dark:border-zinc-700 rounded-bl-sm"
                    }">
                        ${escapeChatHtml(msg.text)}
                    </div>
                </div>
            `;
        })
        .join("");

    listEl.scrollTop = listEl.scrollHeight;
}

/**
 * Open the Service Chat slide-over drawer for a given service event.
 */
export function openServiceChat(serviceId) {
    activeChatServiceId = serviceId;

    const drawer = document.getElementById("service-chat-drawer");
    const backdrop = document.getElementById("service-chat-backdrop");
    const titleEl = document.getElementById("service-chat-title");
    const subtitleEl = document.getElementById("service-chat-subtitle");
    const authHint = document.getElementById("service-chat-auth-hint");
    const sendBtn = document.getElementById("service-chat-send-btn");
    const badgeEl = document.getElementById("service-chat-unread-badge");

    if (badgeEl) {
        badgeEl.classList.add("hidden");
        badgeEl.textContent = "0";
    }

    const { event, members } = getServiceDetailsById(serviceId);
    if (titleEl) titleEl.textContent = event ? event.title : "Service Chat";
    if (subtitleEl) {
        subtitleEl.textContent = event
            ? `${event.date || "TBD"} • Call: ${event.time || "TBD"}`
            : "No active service selected";
    }

    renderRosteredMembersBar(event, members);

    const user = getCurrentChatUser();
    if (authHint) authHint.classList.toggle("hidden", Boolean(user));
    if (sendBtn) sendBtn.disabled = !user;

    if (backdrop) backdrop.classList.remove("hidden");
    if (drawer) {
        requestAnimationFrame(() => {
            drawer.classList.remove("translate-x-full");
        });
    }

    subscribeToServiceMessages(serviceId);
    if (window.lucide) window.lucide.createIcons();
}

/**
 * Close the Service Chat slide-over drawer and detach listener.
 */
export function closeServiceChat() {
    const drawer = document.getElementById("service-chat-drawer");
    const backdrop = document.getElementById("service-chat-backdrop");

    if (drawer) drawer.classList.add("translate-x-full");
    if (backdrop) {
        setTimeout(() => {
            backdrop.classList.add("hidden");
        }, 200);
    }

    if (unsubscribeServiceChat) {
        unsubscribeServiceChat();
        unsubscribeServiceChat = null;
    }
}

/**
 * Subscribe to real-time messages for a specific service from Firestore `service_chats`.
 */
async function subscribeToServiceMessages(serviceId) {
    if (unsubscribeServiceChat) {
        unsubscribeServiceChat();
        unsubscribeServiceChat = null;
    }

    const db = await ensureChatBackendReady();
    if (!db || !serviceId) {
        setChatStatus(db ? "No service selected" : "Add config.js to connect", !db);
        renderEmptyMessagesState();
        return;
    }

    try {
        // Query without orderBy to avoid requiring a composite Firestore index; sort client-side
        const q = query(
            collection(db, SERVICE_CHATS_COLLECTION),
            where("serviceId", "==", serviceId)
        );

        unsubscribeServiceChat = onSnapshot(
            q,
            (snapshot) => {
                setChatStatus("service_chats • Connected", false);
                const messages = [];
                snapshot.forEach((docSnap) => {
                    messages.push({ id: docSnap.id, ...docSnap.data() });
                });
                messages.sort((a, b) => {
                    const ta = a.createdAt?.toMillis ? a.createdAt.toMillis() : 0;
                    const tb = b.createdAt?.toMillis ? b.createdAt.toMillis() : 0;
                    return ta - tb;
                });
                renderMessagesList(messages);
            },
            (err) => {
                console.warn("Service chat listener error:", err);
                setChatStatus(
                    err?.code === "permission-denied"
                        ? "Rules: allow service_chats"
                        : `Error: ${err?.code || "connection"}`,
                    true
                );
                renderEmptyMessagesState();
            }
        );
    } catch (err) {
        console.warn("Could not subscribe to service_chats:", err);
        setChatStatus(`Error: ${err?.code || "connection"}`, true);
        renderEmptyMessagesState();
    }
}

/**
 * Persist a new chat message to the Firestore `service_chats` collection.
 */
export async function sendServiceChatMessage(e) {
    e.preventDefault();

    const inputEl = document.getElementById("service-chat-input");
    const sendBtn = document.getElementById("service-chat-send-btn");
    const text = (inputEl?.value || "").trim();
    if (!text || !activeChatServiceId) return;

    const user = getCurrentChatUser();
    if (!user) {
        if (typeof window.openAuthModal === "function") {
            window.openAuthModal("login");
        }
        return;
    }

    const db = await ensureChatBackendReady();
    if (!db) {
        console.warn("Firestore is not configured. Add config.js to persist messages.");
        setChatStatus("Missing config.js", true);
        return;
    }

    if (sendBtn) sendBtn.disabled = true;
    try {
        await addDoc(collection(db, SERVICE_CHATS_COLLECTION), {
            serviceId: activeChatServiceId,
            senderId: user.memberId || "",
            senderName: user.name || "Team Member",
            text,
            createdAt: serverTimestamp()
        });
        if (inputEl) inputEl.value = "";
        setChatStatus("service_chats • Connected", false);
    } catch (err) {
        console.error("Failed to send service chat message:", err);
        setChatStatus(
            err?.code === "permission-denied"
                ? "Rules: allow service_chats"
                : `Send failed: ${err?.code || "error"}`,
            true
        );
    } finally {
        if (sendBtn) sendBtn.disabled = false;
    }
}

// Allow pressing Enter (without Shift) to send a message
document.getElementById("service-chat-input")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        document.getElementById("service-chat-form")?.requestSubmit();
    }
});

// Expose handlers globally for inline HTML attributes
window.openServiceChat = openServiceChat;
window.closeServiceChat = closeServiceChat;
window.sendServiceChatMessage = sendServiceChatMessage;

window.ServiceChat = {
    openForActiveEvent: () => {
        try {
            const raw = localStorage.getItem(GENERAL_STATE_BACKUP_KEY);
            const parsed = raw ? JSON.parse(raw) : null;
            const activeId = parsed?.activeEventId || parsed?.events?.[0]?.id || "";
            openServiceChat(activeId);
        } catch (err) {
            openServiceChat("");
        }
    },
    toggleNotificationsPopover: () => {
        const popover = document.getElementById("chat-notifications-popover");
        if (popover) popover.classList.toggle("hidden");
    },
    closeNotificationsPopover: () => {
        const popover = document.getElementById("chat-notifications-popover");
        if (popover) popover.classList.add("hidden");
    }
};
