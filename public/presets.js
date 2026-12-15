// Ready-made templates. Edit the text, add your own image/links, then submit for approval.
window.PRESETS = [
  // ---------------- Text ----------------
  {
    kind: 'text', title: 'Welcome offer', desc: 'Greet new leads with a first-order discount',
    def: {
      name: 'welcome_offer', category: 'MARKETING',
      body: 'Hi {{1}} 👋\n\nWelcome to *Your Brand*! As a thank-you for joining us, here is an exclusive *{{2}} OFF* on your first order. 🎁\n\n✅ Premium quality\n✅ Fast delivery\n✅ Easy returns\n\nUse code *WELCOME* at checkout. Offer valid till {{3}}.',
      examples: { 1: 'Priya', 2: '20%', 3: '31 Dec' },
      footer: 'Reply STOP to unsubscribe',
      buttons: [
        { type: 'URL', text: 'Shop now', url: 'https://yourwebsite.com' },
        { type: 'PHONE_NUMBER', text: 'Call us', phone: '+919876543210' },
      ],
    },
  },
  {
    kind: 'text', title: 'Event / webinar invite', desc: 'Invite contacts to a webinar or store event',
    def: {
      name: 'event_invite', category: 'MARKETING', headerText: "You're invited! 🎟️",
      body: "Hello {{1}},\n\nJoin our free webinar *{{2}}* on _{{3}}_.\n\n📌 What you'll learn:\n- Proven growth strategies\n- Live Q&A with experts\n- Exclusive attendee offers\n\nSeats are limited. Reserve yours today!",
      examples: { 1: 'Arun', 2: 'Grow Your Business on WhatsApp', 3: '20 Dec, 11 AM' },
      footer: 'Reply STOP to unsubscribe',
      buttons: [
        { type: 'URL', text: 'Register now', url: 'https://yourwebsite.com/webinar' },
        { type: 'QUICK_REPLY', text: 'Remind me' },
      ],
    },
  },
  {
    kind: 'text', title: 'Festival greetings', desc: 'Greeting with your social media links',
    def: {
      name: 'festival_greetings', category: 'MARKETING',
      body: 'Dear {{1}},\n\nWishing you and your family a joyful *{{2}}*! ✨🪔\n\nThank you for being part of our journey. Stay connected with us:\n📸 Instagram: https://instagram.com/yourbrand\n👍 Facebook: https://facebook.com/yourbrand\n▶️ YouTube: https://youtube.com/@yourbrand\n\nWarm wishes,\nTeam Your Brand',
      examples: { 1: 'Kavya', 2: 'Pongal' },
      footer: 'Reply STOP to unsubscribe',
      buttons: [{ type: 'URL', text: 'Visit website', url: 'https://yourwebsite.com' }],
    },
  },
  {
    kind: 'text', title: 'Lead follow-up', desc: 'Ask enquiries if they want a call back',
    def: {
      name: 'lead_follow_up', category: 'MARKETING',
      body: 'Hi {{1}}, thanks for your interest in *{{2}}*! 😊\n\nWould you like our expert to call you with the details, pricing and current offers?\n\n📞 Or call us directly: +91 98765 43210',
      examples: { 1: 'Rahul', 2: 'Digital Marketing Package' },
      footer: 'Reply STOP to unsubscribe',
      buttons: [
        { type: 'QUICK_REPLY', text: 'Yes, call me' },
        { type: 'QUICK_REPLY', text: 'Send details' },
        { type: 'QUICK_REPLY', text: 'Not now' },
      ],
    },
  },

  // ---------------- Image ----------------
  {
    kind: 'image', title: 'Product launch', desc: 'Image + launch price + buy button',
    def: {
      name: 'product_launch', category: 'MARKETING',
      body: 'Hi {{1}}, something new is here! 🚀\n\nIntroducing *{{2}}*, designed to make your life easier.\n\n⭐ Launch price: *{{3}}*\n⏰ Limited stock\n\nTap below to explore before it sells out!',
      examples: { 1: 'Divya', 2: 'Herbal Hair Oil', 3: '₹299' },
      footer: 'Reply STOP to unsubscribe',
      buttons: [
        { type: 'URL', text: 'Buy now', url: 'https://yourwebsite.com/new' },
        { type: 'QUICK_REPLY', text: 'Tell me more' },
      ],
    },
  },
  {
    kind: 'image', title: 'Flash sale poster', desc: 'Sale poster with store location and call button',
    def: {
      name: 'flash_sale', category: 'MARKETING',
      body: '🔥 *FLASH SALE* 🔥\n\nHi {{1}}, flat *{{2}} OFF* on everything, today only!\n\n🛍️ Shop online or visit our store\n📍 {{3}}\n\nHurry, offer ends at midnight! ⏰',
      examples: { 1: 'Karthik', 2: '30%', 3: 'Anna Nagar, Chennai' },
      footer: 'Reply STOP to unsubscribe',
      buttons: [
        { type: 'URL', text: 'Shop now', url: 'https://yourwebsite.com/sale' },
        { type: 'PHONE_NUMBER', text: 'Call store', phone: '+919876543210' },
      ],
    },
  },
  {
    kind: 'image', title: 'Follow us on social', desc: 'Grow your Instagram, Facebook and LinkedIn',
    def: {
      name: 'follow_us_social', category: 'MARKETING',
      body: 'Hi {{1}}! 👋\n\nFollow *Your Brand* for daily tips, offers and behind-the-scenes updates:\n\n📸 Instagram: https://instagram.com/yourbrand\n👍 Facebook: https://facebook.com/yourbrand\n💼 LinkedIn: https://linkedin.com/company/yourbrand\n\nSee you there! 💚',
      examples: { 1: 'Meena' },
      footer: 'Reply STOP to unsubscribe',
      buttons: [
        { type: 'URL', text: 'Follow on Instagram', url: 'https://instagram.com/yourbrand' },
        { type: 'URL', text: 'Visit website', url: 'https://yourwebsite.com' },
      ],
    },
  },

  // ---------------- Carousel ----------------
  {
    kind: 'carousel', title: 'Product catalogue', desc: '3 swipeable product cards with prices',
    def: {
      name: 'product_catalogue', category: 'MARKETING',
      body: 'Hi {{1}}, check out our bestsellers this week! 🛍️ Swipe to see more 👉',
      examples: { 1: 'Suresh' },
      cards: [
        { body: '*Classic Cotton Shirt*\nNow ₹799 _(was ₹1,199)_', buttons: [{ type: 'URL', text: 'Buy now', url: 'https://yourwebsite.com/shirt' }, { type: 'QUICK_REPLY', text: 'More info' }] },
        { body: '*Slim Fit Jeans*\nNow ₹1,299 _(was ₹1,899)_', buttons: [{ type: 'URL', text: 'Buy now', url: 'https://yourwebsite.com/jeans' }, { type: 'QUICK_REPLY', text: 'More info' }] },
        { body: '*Leather Sneakers*\nNow ₹1,999 _(was ₹2,799)_', buttons: [{ type: 'URL', text: 'Buy now', url: 'https://yourwebsite.com/sneakers' }, { type: 'QUICK_REPLY', text: 'More info' }] },
      ],
    },
  },
  {
    kind: 'carousel', title: 'Services showcase', desc: 'Show your services as swipeable cards',
    def: {
      name: 'services_showcase', category: 'MARKETING',
      body: 'Hello {{1}}, here is how we can help your business grow 🚀',
      examples: { 1: 'Anitha' },
      cards: [
        { body: '*Social Media Marketing*\nGrow followers and leads with daily content.', buttons: [{ type: 'URL', text: 'Learn more', url: 'https://yourwebsite.com/social' }, { type: 'QUICK_REPLY', text: 'Get a quote' }] },
        { body: '*Website Design*\nFast, mobile-friendly websites that convert.', buttons: [{ type: 'URL', text: 'Learn more', url: 'https://yourwebsite.com/web' }, { type: 'QUICK_REPLY', text: 'Get a quote' }] },
        { body: '*Google & Meta Ads*\nTargeted ads that bring real customers.', buttons: [{ type: 'URL', text: 'Learn more', url: 'https://yourwebsite.com/ads' }, { type: 'QUICK_REPLY', text: 'Get a quote' }] },
      ],
    },
  },
];
