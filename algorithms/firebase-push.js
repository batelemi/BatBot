const admin = require("firebase-admin");

let messaging = null;

function initializeFirebasePush() {
  const serviceAccountJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;

  if (!serviceAccountJson) {
    console.warn("Firebase Push désactivé : identifiants absents.");
    return false;
  }

  try {
    const serviceAccount = JSON.parse(serviceAccountJson);
    console.log("FIREBASE DIAGNOSTIC:", { fields: Object.keys(serviceAccount), privateKeyPresent: typeof serviceAccount.private_key === "string" && serviceAccount.private_key.length > 0, clientEmailPresent: typeof serviceAccount.client_email === "string" && serviceAccount.client_email.length > 0 });

    if (admin.getApps().length === 0) {
      admin.initializeApp({
        credential: admin.cert(serviceAccount)
      });
    }

    messaging = require("firebase-admin/messaging").getMessaging(admin.getApp());
    console.log("Firebase Push initialisé.");
    return true;
  } catch (error) {
    console.error("Erreur initialisation Firebase Push:", error.message);
    console.error("TRACE FIREBASE:", error.stack);
    return false;
  }
}

async function sendPushNotificationDetailed(token, title, body, url) {
  if (!messaging) {
    return { success: false, invalidToken: false, error: "Firebase indisponible" };
  }

  try {
    await messaging.send({
      token,
      notification: { title, body },
      data: { url: String(url || "https://www.batbot.pro/") }
    });

    return { success: true, invalidToken: false, error: null };
  } catch (error) {
    const invalidCodes = [
      "messaging/invalid-registration-token",
      "messaging/registration-token-not-registered"
    ];

    const invalidToken = invalidCodes.includes(error.code);

    console.error(
      "Erreur envoi notification Firebase:",
      error.code || error.message
    );

    return {
      success: false,
      invalidToken,
      error: error.code || error.message
    };
  }
}

async function sendPushNotification(token, title, body, url) {
  const result = await sendPushNotificationDetailed(token, title, body, url);
  return result.success;
}

module.exports = {
  initializeFirebasePush,
  sendPushNotification,
  sendPushNotificationDetailed
};
