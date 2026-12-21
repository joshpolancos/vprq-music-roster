/**
 * service-chat.js
 * ---------------------------------------------------------------------------
 * Dedicated backend logic module for VPRQ Service Event Chat & Notifications.
 * - Zero mock data: reads/writes strictly from Cloud Firestore collections
 *   (`service_messages` and `service_chat_reads`).
 * - Exposes a clean API on `window.ServiceChat` for UI-only frontend calls.
 * ---------------------------------------------------------------------------
 */

import {
    getFirestore,
    collection,
    doc,
    addDoc,
    setDoc,
    getDocs,
    query,
    where,
    orderBy,
    onSnapshot,
    serverTimestamp
} from "https://www.gstatic.com/firebasejs/11.6.1/firebase-firestore.js";

const CHAT_COLLECTIONS = {
    MESSAGES: "service_messages",
    READS: "service_chat_reads"
};

let dbInstance = null;
let currentUserRef = null;
let getRosteredServiceIdsFn = () => [];
let onMessagesUpdatedCallback = null;
let onNotificationsUpdatedCallback = null;

let activeServiceId = null;
let unsubscribeActiveChat = null;
let unsubscribeNotificationListeners = [];

// Live in-memory state populated exclusively from backend snapshots
const unreadCountsByService = new Map(); // serviceId -> number
const lastReadTimestamps = new Map();    // serviceId -> epoch ms

/**
 * Initializes the chat module with the app's Firestore instance & user getters.
 */
function init({
    db,
    getCurrentUser,
    getRosteredServiceIds,
    onMessagesUpdated,
    onNotificationsUpdated
}) {
    dbInstance = db || (typeof getFirestore === "function" ? getFirestore() : null);
    currentUserRef = typeof getCurrentUser === "function" ? getCurrentUser : () => null;
    getRosteredServiceIdsFn =
        typeof getRosteredServiceIds === "function" ? getRosteredServiceIds : () => [];
    onMessagesUpdatedCallback =
        typeof onMessagesUpdated === "function" ? onMessagesUpdated : () => {};
    onNotificationsUpdatedCallback =
        typeof onNotificationsUpdated === "function" ? onNotificationsUpdated : () => {};

    if (!dbInstance) {
        console.warn("[ServiceChat] Firestore instance not provided. Chat waiting for backend.");
        return;
    }

    startNotificationWatchers();
}

/**
 * Loads the current user's last-read timestamps from `service_chat_reads`
 * and subscribes to real-time message updates for every service they are rostered on.
 */
async function startNotificationWatchers() {
    stopNotificationWatchers();

    const user = currentUserRef();
    if (!dbInstance || !user || !user.memberId) {
        unreadCountsByService.clear();
        emitNotificationUpdate();
        return;
    }

    // 1. Fetch persisted read receipts from backend
    try {
        const readsQuery = query(
            collection(dbInstance, CHAT_COLLECTIONS.READS),
            where("memberId", "==", user.memberId)
        );
        const readsSnap = await getDocs(readsQuery);
        readsSnap.forEach((docSnap) => {
            const data = docSnap.data();
            if (data.serviceId && data.lastReadAt) {
                const ms =
                    typeof data.lastReadAt.toMillis === "function"
                        ? data.lastReadAt.toMillis()
                        : Number(data.lastReadAt) || 0;
                lastReadTimestamps.set(data.serviceId, ms);
            }
        });
    } catch (err) {
        console.error("[ServiceChat] Failed to fetch read receipts from backend:", err);
    }

    // 2. Subscribe to messages across all services the user is rostered on
    const serviceIds = getRosteredServiceIdsFn() || [];
    if (serviceIds.length === 0) {
        emitNotificationUpdate();
        return;
    }

    // Firestore `in` queries support up to 30 items per batch; chunk if needed
    for (let i = 0; i < serviceIds.length; i += 30) {
        const batchIds = serviceIds.slice(i, i + 30);
        const q = query(
            collection(dbInstance, CHAT_COLLECTIONS.MESSAGES),
            where("serviceId", "in", batchIds),
            orderBy("createdAt", "desc")
        );

        const unsub = onSnapshot(
            q,
            (snapshot) => {
                // Recompute unread counts for services in this batch
                batchIds.forEach((sid) => unreadCountsByService.set(sid, 0));

                snapshot.forEach((docSnap) => {
                    const msg = docSnap.data();
                    if (!msg || !msg.serviceId) return;
                    if (msg.senderId === user.memberId) return; // Don't notify own messages
                    if (msg.serviceId === activeServiceId) return; // Currently viewing this chat

                    const msgTime =
                        msg.createdAt && typeof msg.createdAt.toMillis === "function"
                            ? msg.createdAt.toMillis()
                            : Number(msg.clientTimestamp) || 0;
                    const lastRead = lastReadTimestamps.get(msg.serviceId) || 0;

                    if (msgTime > lastRead) {
                        const prev = unreadCountsByService.get(msg.serviceId) || 0;
                        unreadCountsByService.set(msg.serviceId, prev + 1);
                    }
                });

                emitNotificationUpdate();
            },
            (err) => {
                console.error("[ServiceChat] Notification listener error:", err);
            }
        );

        unsubscribeNotificationListeners.push(unsub);
    }
}

/**
 * Stops all active notification listeners.
 */
function stopNotificationWatchers() {
    unsubscribeNotificationListeners.forEach((unsub) => {
        try {
            unsub();
        } catch (e) {}
    });
    unsubscribeNotificationListeners = [];
}

/**
 * Opens a real-time message subscription for a specific service event.
 * Automatically marks the service chat as read for the logged-in user.
 */
function subscribeToServiceChat(serviceId) {
    unsubscribeFromServiceChat();
    activeServiceId = serviceId || null;

    if (!dbInstance || !serviceId) {
        onMessagesUpdatedCallback([]);
        return;
    }

    const q = query(
        collection(dbInstance, CHAT_COLLECTIONS.MESSAGES),
        where("serviceId", "==", serviceId),
        orderBy("createdAt", "asc")
    );

    unsubscribeActiveChat = onSnapshot(
        q,
        (snapshot) => {
            const messages = [];
            snapshot.forEach((docSnap) => {
                const data = docSnap.data();
                messages.push({
                    id: docSnap.id,
                    serviceId: data.serviceId,
                    senderId: data.senderId,
                    senderName: data.senderName,
                    senderRole: data.senderRole || "",
                    senderColor: data.senderColor || "",
                    text: data.text || "",
                    createdAt:
                        data.createdAt && typeof data.createdAt.toMillis === "function"
                            ? data.createdAt.toMillis()
                            : Number(data.clientTimestamp) || Date.now()
                });
            });

            onMessagesUpdatedCallback(messages);
            markServiceAsRead(serviceId);
        },
        (err) => {
            console.error("[ServiceChat] Active chat subscription error:", err);
            onMessagesUpdatedCallback([], err);
        }
    );
}

/**
 * Unsubscribes from the currently open service chat.
 */
function unsubscribeFromServiceChat() {
    if (unsubscribeActiveChat) {
        try {
            unsubscribeActiveChat();
        } catch (e) {}
        unsubscribeActiveChat = null;
    }
    activeServiceId = null;
}

/**
 * Sends a new message to Firestore for the given service event.
 * Rejects if no user is logged in or message text is empty.
 */
async function sendMessage(serviceId, rawText) {
    const user = currentUserRef();
    const text = String(rawText || "").trim();

    if (!dbInstance) {
        throw new Error("Backend Firestore database is not connected.");
    }
    if (!user || !user.memberId) {
        throw new Error("Please sign in with your profile before sending a message.");
    }
    if (!serviceId) {
        throw new Error("No service event selected.");
    }
    if (!text) {
        throw new Error("Message cannot be empty.");
    }

    const payload = {
        serviceId,
        senderId: user.memberId,
        senderName: user.name || "Team Member",
        senderRole: Array.isArray(user.roles) && user.roles[0] ? user.roles[0] : "Member",
        senderColor: user.color || "from-indigo-500 to-blue-600",
        text,
        createdAt: serverTimestamp(),
        clientTimestamp: Date.now()
    };

    const docRef = await addDoc(collection(dbInstance, CHAT_COLLECTIONS.MESSAGES), payload);
    await markServiceAsRead(serviceId);
    return { id: docRef.id, ...payload };
}

/**
 * Persists the current user's read timestamp for a service chat in Firestore
 * and clears its local unread count.
 */
async function markServiceAsRead(serviceId) {
    const user = currentUserRef();
    if (!serviceId) return;

    const nowMs = Date.now();
    lastReadTimestamps.set(serviceId, nowMs);
    unreadCountsByService.set(serviceId, 0);
    emitNotificationUpdate();

    if (!dbInstance || !user || !user.memberId) return;

    const readDocId = `${serviceId}_${user.memberId}`;
    try {
        await setDoc(
            doc(dbInstance, CHAT_COLLECTIONS.READS, readDocId),
            {
                id: readDocId,
                serviceId,
                memberId: user.memberId,
                lastReadAt: serverTimestamp()
            },
            { merge: true }
        );
    } catch (err) {
        console.warn("[ServiceChat] Could not persist read receipt:", err);
    }
}

/**
 * Emits the aggregated unread notification state to the frontend UI callback.
 */
function emitNotificationUpdate() {
    let totalUnread = 0;
    const perService = {};
    unreadCountsByService.forEach((count, serviceId) => {
        perService[serviceId] = count;
        totalUnread += count;
    });

    onNotificationsUpdatedCallback({
        totalUnread,
        perService
    });
}

/**
 * Public API exposed to the frontend UI.
 */
window.ServiceChat = {
    COLLECTIONS: CHAT_COLLECTIONS,
    init,
    startNotificationWatchers,
    stopNotificationWatchers,
    subscribeToServiceChat,
    unsubscribeFromServiceChat,
    sendMessage,
    markServiceAsRead,
    getUnreadCountForService: (serviceId) => unreadCountsByService.get(serviceId) || 0,
    getTotalUnreadCount: () => {
        let sum = 0;
        unreadCountsByService.forEach((c) => (sum += c));
        return sum;
    }
};

export {
    CHAT_COLLECTIONS,
    init,
    startNotificationWatchers,
    stopNotificationWatchers,
    subscribeToServiceChat,
    unsubscribeFromServiceChat,
    sendMessage,
    markServiceAsRead
};