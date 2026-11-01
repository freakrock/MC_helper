require('dotenv').config();  

const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const multer = require('multer');
const path = require('path');
const config = require('./config');

// Импорт роутов
const authRoutes = require('./routes/auth');
const productRoutes = require('./routes/productRoutes');
const assemblyRoutes = require('./routes/assemblyRoutes');
const materialRoutes = require('./routes/materialRoutes');
const warehouseRoutes = require('./routes/warehouseRoutes');
const itemRoutes = require('./routes/itemRoutes');
const productionPlanRoutes = require('./routes/productionPlanRoutes');
const cehUserRoutes = require('./routes/cehUserRoutes');
const daystatsRoutes = require('./routes/daystatsRoutes');
const equipmentRoutes = require('./routes/equipmentRoutes');
const planRoutes = require('./routes/planRoutes');
const zhurnalotladkiRoutes = require('./routes/zhurnalotladkiRoutes');
const otkdaystatsRoutes = require('./routes/otkdaystatsRoutes');
const instrumentRoutes = require('./routes/instrumentRoutes');
const productionDataRoutes = require('./routes/productionData');
const shipmentRoutes = require('./routes/shipmentRoutes');
const salaryRoutes = require('./routes/salaryRoutes');
const equipmentPlansRoutes = require('./routes/equipmentPlansRoutes');
const deviationsRouter = require('./routes/deviations');
const analRoutes = require('./routes/analRoutes');
const downtimeRoutes = require('./routes/downtime');
const tvMessagesRouter = require('./routes/tvMessages');
const materialConsumptionRoutes = require('./routes/materialConsumption');
const virtualBalanceRoutes = require('./routes/virtualBalance');
const defectReportsRouter = require('./routes/defectReports');
const inputControlReportsRoutes = require('./routes/inputControlReports');
const specialShipmentRoutes = require('./routes/specialShipments');
const writeOffRoutes = require('./routes/writeOffRoutes');
const taskRoutes = require('./routes/taskRoutes');
const categoryRoutes = require('./routes/categories');
const toolRoutes = require('./routes/tools');
const subcategoryRoutes = require('./routes/subcategories');
const techProcessRoutes = require('./routes/techProcessRoutes');
const timeStatsRouter = require('./routes/timeStats');
const zhurnalOtladkiRouter = require('./routes/zhurnalotladki');
const kbRoutes = require('./routes/kbRoutes');
const analyticsRoutes = require('./routes/analyticsRoutes');
const chartsAnalyticsRoutes = require('./routes/chartsAnalyticsRoutes');
const cleaningShiftsRouter = require('./routes/cleaningShifts');
const cleaningScheduleRouter = require('./routes/cleaningSchedule');
const workSchedulesRouter = require('./routes/workSchedules');
const cleaningPublicRouter = require('./routes/cleaningPublic');
const toolRequestsRoutes = require('./routes/toolRequests');
const purchaseRequestRoutes = require('./routes/purchaseRequestRoutes');
const chatRoutes = require('./routes/chatRoutes');
const ticketRoutes = require('./routes/ticketRoutes');
const { startToolCommandLoop } = require('./services/toolRequestCommands');
const employeeToolRequestsRoutes = require('./routes/employeeToolRequests');
const { startWeeklyReportLoop } = require('./services/weeklyReport');
const { startToolForecastLoop } = require('./services/toolForecast');
const { startToolReminderLoop } = require('./services/toolReminder');

const app = express();

// Middleware
app.use(express.json());
app.use(cors());

// Настройка multer для загрузки файлов
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, 'uploads/');
  },
  filename: (req, file, cb) => {
    cb(null, `${Date.now()}-${file.originalname}`);
  }
});

const upload = multer({ storage: storage });

// Статическое обслуживание файлов
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

// Хранилище для клиентов SSE
app.set('sseClients', []);

// Routes
app.use('/api/tickets', ticketRoutes);
app.use('/api/chat', chatRoutes);
app.use('/api/tech-process-app', authRoutes);
app.use('/api', productRoutes);
app.use('/api', assemblyRoutes);
app.use('/api/materials', materialRoutes);
app.use('/api', warehouseRoutes);
app.use('/api/items', itemRoutes);
app.use('/api/production-plan', productionPlanRoutes);
app.use('/api/cehusers', cehUserRoutes);
app.use('/api/daystats', daystatsRoutes);
app.use('/api/equipment', equipmentRoutes);
app.use('/api/products', productRoutes);
app.use('/api/plans', planRoutes);
app.use('/api/zhurnalotladki', zhurnalotladkiRoutes);
app.use('/api/otkdaystats', otkdaystatsRoutes);
app.use('/api/instruments', instrumentRoutes);
app.use('/api/production-data', productionDataRoutes);
app.use('/api/shipment', shipmentRoutes);
app.use('/api/salary', salaryRoutes);
app.use('/api', equipmentPlansRoutes);
app.use('/api/deviations', deviationsRouter);
app.use('/api', analRoutes);
app.use('/api/downtime', downtimeRoutes);
app.use('/api/tvaccess', tvMessagesRouter);
app.use('/api', materialConsumptionRoutes);
app.use('/api', virtualBalanceRoutes);
app.use('/api', defectReportsRouter);
app.use('/api/inputcontrolreports', inputControlReportsRoutes);
app.use('/api/shipments', specialShipmentRoutes);
app.use('/api', writeOffRoutes);
app.use('/api/tasks', taskRoutes);
app.use('/api/categories', categoryRoutes);
app.use('/api/tools', toolRoutes);
app.use('/api/subcategories', subcategoryRoutes);
app.use('/api/tech-processes', techProcessRoutes);
app.use('/api/timestats', timeStatsRouter);
app.use('/api/zhurnalotladki', zhurnalOtladkiRouter);
app.use('/api/kb', kbRoutes);
app.use('/api/analytics', analyticsRoutes);
app.use('/api/charts-analytics', chartsAnalyticsRoutes);
app.use('/api/cleaning-shifts', cleaningShiftsRouter);
app.use('/api/cleaning-schedule', cleaningScheduleRouter);
app.use('/api/work-schedules', workSchedulesRouter);
app.use('/api/cleaning/public', cleaningPublicRouter);
app.use('/api/tool-requests', toolRequestsRoutes);
app.use('/api', purchaseRequestRoutes);
app.use('/api/employee-tool-requests', employeeToolRequestsRoutes);

// Connect to MongoDB
console.log('Попытка подключения к:', config.mongoURI ? '*** скрытый URI ***' : 'UNDEFINED (Проверьте config.js!)');

mongoose.connect(config.mongoURI)
  .then(() => {
    console.log('✅ MongoDB подключена успешно');
    
    const PORT = process.env.PORT || 5000;
    app.listen(PORT, () => {
      console.log(`🚀 Server running on port ${PORT}`);
      
      // 🆕 ОДИН раз инициализируем все сервисы ПОСЛЕ успешного старта сервера
      require('./services/tgBridge').initBridge();
      startToolCommandLoop();
      startWeeklyReportLoop();
      startToolForecastLoop();
      startToolReminderLoop();
      
      console.log('✅ Все фоновые сервисы запущены');
    });
  })
  .catch(err => {
    console.error('❌ КРИТИЧЕСКАЯ ОШИБКА подключения к MongoDB:', err.message);
    console.error('Проверьте: 1) Запущена ли MongoDB? 2) Правильный ли URI в config.js?');
    process.exit(1); 
  });
