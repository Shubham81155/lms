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
  'apiError.GRADE_NEEDS_APPROVAL': 'यह कोर्स ग्रेडबुक का उपयोग करता है: अंतिम ग्रेड व्यवस्थापक की स्वीकृति के बाद वहीं से लिया जाता है',
  'apiError.EXTENSION_NO_DUE_DATE': 'इस कार्य की कोई अंतिम तिथि नहीं है, इसलिए बढ़ाने के लिए कुछ नहीं है। पहले अंतिम तिथि तय करें',
  'apiError.COURSE_LIMIT_REACHED':
    'आपके प्लान में {limit} कोर्स की अनुमति है और सभी उपयोग में हैं। कोई कोर्स संग्रहित करें या प्लान अपग्रेड करें।',
  'apiError.SEAT_LIMIT_REACHED': '{limit} सीटों का कोटा पूरा हो चुका है',
  'apiError.SUPPORT_NO_CREDENTIALS': 'सहायता खाते का अपना पासवर्ड, पासकी या दो-चरणीय साइन-इन नहीं हो सकता।',
  'apiError.SSO_SECRET_REQUIRED': 'क्लाइंट सीक्रेट फिर से दर्ज करें: जारीकर्ता बदल गया है',
  'apiError.USER_ALREADY_JOINED': 'इस व्यक्ति का खाता पहले से है; इसके बजाय उसे निलंबित करें',
  'apiError.RESET_LINK_INVALID': 'यह रीसेट लिंक अमान्य है या इसकी अवधि समाप्त हो चुकी है',
  'apiError.AI_HOURLY_LIMIT': 'आप AI अनुरोधों की प्रति घंटे की सीमा तक पहुँच चुके हैं। कृपया बाद में फिर कोशिश करें।',
  'apiError.CANNOT_CHANGE_OWN_ROLE': 'आप अपनी भूमिका स्वयं नहीं बदल सकते',
  'apiError.TENANT_SUSPENDED': 'यह संगठन निलंबित कर दिया गया है। कृपया प्लेटफ़ॉर्म ऑपरेटर से संपर्क करें।',
  'apiError.TRIAL_ENDED': 'आपका ट्रायल समाप्त हो गया है — जारी रखने के लिए हमसे संपर्क करें।',
  'apiError.PAYMENT_LAPSED': 'आपकी सदस्यता की अवधि समाप्त हो गई है — जारी रखने के लिए बिलिंग में जाकर भुगतान या नवीनीकरण करें।',
  'apiError.PAYMENT_IN_PROGRESS':
    'आपके पिछले भुगतान की पुष्टि अभी हो रही है। दोबारा भुगतान न करें: कुछ मिनट बाद यह पेज फिर से लोड करें, और कुछ न बदले तो हमसे संपर्क करें',
  'apiError.PAYMENT_STATE_UNKNOWN':
    'हम यह नहीं जाँच सके कि आपका पिछला भुगतान सफल हुआ या नहीं। कुछ भी बदला नहीं गया है; कुछ मिनट बाद फिर कोशिश करें',
  'apiError.PLAN_PRICE_CHANGED': 'इस प्लान की कीमत अभी बदली है। सदस्यता लेने से पहले पेज फिर से लोड करके कीमत देख लें',
  'apiError.NO_SUBSCRIPTION': 'इस संगठन की कोई सदस्यता नहीं है जिसे रद्द किया जा सके',
  'apiError.SUBSCRIPTION_NOT_PAID_ONLINE': 'यह प्लान मैन्युअल रूप से दिया गया था, Razorpay से भुगतान नहीं हुआ: इसके बजाय प्लान हटाएँ',
  'apiError.PAYMENT_PROVIDER_FAILED': 'Razorpay सदस्यता रद्द नहीं कर सका। कुछ भी बदला नहीं गया है; फिर से कोशिश करें',
  'apiError.SUPPORT_READ_ONLY': 'सपोर्ट एक्सेस केवल पढ़ने के लिए है: बदलाव की अनुमति नहीं है।',
};
