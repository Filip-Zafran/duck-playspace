import 'dotenv/config';
import { getPool, initializeDatabase } from './db.js';

import { QUIZ_ID, quizData } from './quiz-seed.js';

async function initializeQuiz() {
  try {
    console.log('🚀 Initializing Code of Conduct Quiz...\n');

    // Initialize database first
    await initializeDatabase();

    const pool = getPool();

    // Check if quiz already exists
    const existingQuiz = await pool.query('SELECT id FROM quizzes WHERE id = $1', [QUIZ_ID]);

    if (existingQuiz.rows.length > 0) {
      console.log('⚠️  Quiz already exists. Skipping initialization.');
      console.log(`Quiz ID: ${QUIZ_ID}`);
      process.exit(0);
    }

    // Insert quiz
    await pool.query(
      `INSERT INTO quizzes (id, title, description, required_score_percent, reward_location, reward_address, meeting_time)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [QUIZ_ID, quizData.title, quizData.description, quizData.required_score_percent, quizData.reward_location, quizData.reward_address, quizData.meeting_time]
    );

    // Insert questions and options
    for (let i = 0; i < quizData.questions.length; i++) {
      const q = quizData.questions[i];
      const result = await pool.query(
        `INSERT INTO quiz_questions (quiz_id, question_text, correct_answer, explanation, display_order)
         VALUES ($1, $2, $3, $4, $5) RETURNING id`,
        [QUIZ_ID, q.question_text, q.correct_answer, q.explanation || null, i]
      );

      const questionId = result.rows[0].id;

      // Insert options
      for (const [letter, text] of Object.entries(q.options)) {
        await pool.query(
          `INSERT INTO quiz_options (question_id, option_letter, option_text)
           VALUES ($1, $2, $3)`,
          [questionId, letter, text]
        );
      }
    }

    console.log('✅ Quiz initialized successfully!');
    console.log('\n📋 Quiz Details:');
    console.log(`   Quiz ID: ${QUIZ_ID}`);
    console.log(`   Title: ${quizData.title}`);
    console.log(`   Total Questions: ${quizData.questions.length}`);
    console.log(`   Reward Location: ${quizData.reward_location}`);
    console.log(`   Meeting Time: ${quizData.meeting_time}`);
    console.log('\n🎯 Access the quiz at: http://localhost:3000/quiz');
    console.log('\n📍 Quiz Rewards:');
    console.log(`   Location: ${quizData.reward_location}`);
    console.log(`   Address: ${quizData.reward_address}`);
    console.log(`   Time: ${quizData.meeting_time}`);

    process.exit(0);

  } catch (error) {
    console.error('❌ Error initializing quiz:', error.message);
    console.error(error);
    process.exit(1);
  }
}

initializeQuiz();
