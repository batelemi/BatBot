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

    if (!admin.apps.length) {
      admin.initializeApp({
        credential: admin.credential.cert(serviceAccount)
      });
    }

    messaging = admin.messaging();
    console.log("Firebase Push initialisé.");
    return true;
  } catch (error) {
    console.error("Erreur initialisation Firebase Push:", error.message);
    return false;
  }
}

async function sendPushNotification(token, title, body, url) {
  if (!messaging) return false;

  try {
    await messaging.send({
      token,
      notification: { title, body },
      data: { url: String(url || "https://www.batbot.pro/") }
    });
    return true;
  } catch (error) {
    console.error("Erreur envoi notification Firebase:", error.code || error.message);
    return false;
  }
}

module.exports = {
  initializeFirebasePush,
  sendPushNotification
};
