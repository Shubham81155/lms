import type { apiErrorEn } from './x-apierror.en';

// हिन्दी संदेश for API errors that carry a stable code, spread into hi.ts.
export const apiErrorHi: Record<keyof typeof apiErrorEn, string> = {
  'apiError.VALIDATION_FAILED': 'दी गई जानकारी सही नहीं है। कृपया जाँचकर फिर कोशिश करें।',
  'apiError.ALREADY_EXISTS': 'यह पहले से मौजूद है',
  'apiError.NOT_FOUND': 'यह नहीं मिला',
  'apiError.REFERENCE_INVALID': 'चुना गया कोई आइटम अब मौजूद नहीं है या मान्य नहीं है',
  'apiError.INVALID_CREDENTIALS': 'ईमेल या पासवर्ड गलत है',
  'apiError.MFA_REQUIRED': 'सत्यापन कोड ज़रूरी है',
  'apiError.MFA_INVALID': 'सत्यापन कोड सही नहीं है',
  'apiError.RATE_LIMITED': 'बहुत ज़्यादा अनुरोध हुए। कृपया कुछ देर बाद फिर कोशिश करें।',
  'apiError.UNAUTHENTICATED': 'अनधिकृत: कृपया पहले साइन इन करें',
  'apiError.SESSION_INVALID': 'आपका सत्र अब मान्य नहीं है। कृपया फिर से साइन इन करें।',
  'apiError.FORBIDDEN_NOT_ENROLLED': 'आप इस कोर्स में नामांकित नहीं हैं',
  'apiError.FORBIDDEN_AUDITOR_READ_ONLY': 'अनुमति नहीं है: ऑडिटर केवल देख सकते हैं',
  'apiError.QUIZ_MAX_ATTEMPTS': 'इस क्विज़ के लिए अधिकतम प्रयास ({max}) पूरे हो चुके हैं',
  'apiError.COURSE_LIMIT_REACHED':
    'आपके प्लान में {limit} कोर्स की अनुमति है और सभी उपयोग में हैं। कोई कोर्स संग्रहित करें या प्लान अपग्रेड करें।',
  'apiError.SEAT_LIMIT_REACHED': '{limit} सीटों का कोटा पूरा हो चुका है',
  'apiError.RESET_LINK_INVALID': 'यह रीसेट लिंक अमान्य है या इसकी अवधि समाप्त हो चुकी है',
  'apiError.AI_HOURLY_LIMIT': 'आप AI अनुरोधों की प्रति घंटे की सीमा तक पहुँच चुके हैं। कृपया बाद में फिर कोशिश करें।',
  'apiError.CANNOT_CHANGE_OWN_ROLE': 'आप अपनी भूमिका स्वयं नहीं बदल सकते',
  'apiError.TENANT_SUSPENDED': 'यह संगठन निलंबित कर दिया गया है। कृपया प्लेटफ़ॉर्म ऑपरेटर से संपर्क करें।',
  'apiError.TRIAL_ENDED': 'आपका ट्रायल समाप्त हो गया है — जारी रखने के लिए हमसे संपर्क करें।',
  'apiError.PAYMENT_LAPSED': 'आपकी सदस्यता की अवधि समाप्त हो गई है — जारी रखने के लिए बिलिंग में जाकर भुगतान या नवीनीकरण करें।',
  'apiError.SUPPORT_READ_ONLY': 'सपोर्ट एक्सेस केवल पढ़ने के लिए है: बदलाव की अनुमति नहीं है।',
};
