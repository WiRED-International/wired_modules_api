const app = require('./app');
const sequelize = require('./config/connection');
const port = process.env.PORT || 3000;
const cron = require('node-cron');
const sendCmeReminderJob = require('./services/email/sendCmeReminderJob');
const completeExpiredClassesJob = require('./services/classes/completeExpiredClassesJob');

sequelize.authenticate()
  .then(() => {
    console.log('Database authenticated');

    app.listen(port, () => {
      console.log(`Now listening on: http://localhost:${port}`);

      // 🕒 Run CME reminder job once per day at 00:05
      cron.schedule('5 0 * * *', async () => {
        try {
          await sendCmeReminderJob();
        } catch (err) {
          console.error('❌ CME reminder cron failed:', err);
        }
      });

      // Automatically complete classes whose end date has passed.
      cron.schedule('10 0 * * *', async () => {
        try {
          await completeExpiredClassesJob();
        } catch (err) {
          console.error('Automatic class completion cron failed:', err);
        }
      });
    });
  })
  .catch((err) => {
    console.error('Unable to authenticate database: ', err);
  });


