const express = require("express");
const dotEnv = require('dotenv');
const mongoose = require('mongoose');
const bodyParser = require('body-parser');
const cors = require('cors');
const compression = require('compression'); // NEW: gzip JSON responses (PDFs are skipped automatically)
const path = require('path');

const vendorRoutes = require('./routes/vendorRoutes');
const firmRoutes = require('./routes/firmRoutes');
const productRoutes = require('./routes/productRoutes');
const paymentRoutes = require('./routes/paymentRoutes'); // NEW: Razorpay
const reviewRoutes = require('./routes/reviewRoutes'); // NEW: product reviews
const promoRoutes = require('./routes/promoRoutes'); // promo codes


const app = express()
const PORT = process.env.PORT || 4000;
app.set('trust proxy', 1); // Render/Vercel-style single proxy hop: real client IP for rate limiting

dotEnv.config();

// ✅ 1. Enable JSON body parsing
app.use(express.json());

// UPDATED: removed the debug middleware that logged every request body (it exposed passwords, tokens and customer addresses in Render logs)

//3.Middlewares
app.use(cors({
  origin: [
    'http://localhost:5173', // vendor localhost
    'http://localhost:5174',// customer localhost
    'https://yummy-food-app-frontend.vercel.app',         // vendor deployed
    'https://yummy-food-app-customer-frontend.vercel.app', // customer deployed
    'https://localhost',      // NEW: Android app (Capacitor WebView origin)
    'capacitor://localhost'   // NEW: iOS app (Capacitor WebView origin)
  ],
  credentials: true
}));


// NEW: compress API responses (smaller payloads = faster on mobile data)
app.use(compression());

//mongo DB connection
mongoose
    .connect(process.env.MONGO_URI)
    .then(() => console.log("MongoDB connected successfully!"))
    .catch((error) => console.log(error))

// API Routes
app.use('/vendor', vendorRoutes);
app.use('/firm', firmRoutes)
app.use('/product', productRoutes);
app.use('/payment', paymentRoutes); // NEW: Razorpay
app.use('/review', reviewRoutes); // NEW
app.use('/promo', promoRoutes);
app.use('/uploads', express.static('uploads'));


// ✅ Start server
app.listen(PORT, () => {
  console.log(`Server started and running at ${PORT}`);
  require('./utils/razorpayCheck').checkRazorpayKeys(); // NEW: logs whether the Razorpay keys work
});
