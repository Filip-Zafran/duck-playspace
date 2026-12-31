export const QUIZ_ID = 'coc-2026';

export const quizData = {
  title: '📋 Code of Conduct Quiz',
  description: 'Test your understanding of Duck Playspace\'s Code of Conduct. Answer all questions correctly to unlock the event location and meeting time.',
  required_score_percent: 100,
  reward_location: 'Duck Playspace Event - February 22, 2026',
  reward_address: 'Berlin, Germany - Specific address will be shared with quiz completers',
  meeting_time: '19:00 (7:00 PM)',
  questions: [
    {
      question_text: 'According to our Code of Conduct, what does "Consent is Sexy" mean?',
      correct_answer: 'B',
      explanation: 'Consent must be enthusiastic and a "Yes" can change to "NO" at any time. Physical contact requires enthusiastic consent from all parties involved.',
      options: {
        A: 'Physical contact is okay if one person agrees',
        B: 'All parties must give enthusiastic consent, and a Yes can change to NO at any time',
        C: 'Verbal consent is not necessary if someone seems comfortable'
      }
    },
    {
      question_text: 'What does the Code of Conduct mean by "A NO always means NO"?',
      correct_answer: 'B',
      explanation: 'No refusal is absolute and must be respected immediately. Consent is never assumed and must be ongoing.',
      options: {
        A: 'People might change their mind later, so you can try again',
        B: 'Refusal must be respected immediately and is absolute',
        C: 'It depends on how they say it or their tone of voice'
      }
    },
    {
      question_text: 'If someone appears uncomfortable during a conversation, what should you do?',
      correct_answer: 'B',
      explanation: 'Be attentive to verbal and nonverbal cues. If someone appears uncomfortable, change the subject, pause, or give them space.',
      options: {
        A: 'Continue the conversation to help them relax',
        B: 'Change the subject, pause, or give them space',
        C: 'Ask if they want a drink to make them feel better'
      }
    },
    {
      question_text: 'What pronouns should you use at the Duck Playspace event?',
      correct_answer: 'A',
      explanation: 'Use each participant\'s chosen pronouns. The event encourages participants to share their pronouns (e.g., "Alex (they/them)").',
      options: {
        A: 'Each participant\'s chosen pronouns',
        B: 'Assumed pronouns based on appearance',
        C: 'Traditional pronouns regardless of preference'
      }
    },
    {
      question_text: 'What kind of language should be used at the event?',
      correct_answer: 'A',
      explanation: 'Use gender-neutral language. This event is open and welcoming to people of all orientations and identities. For example, use "everyone" or "friends" instead of "ladies and gentlemen."',
      options: {
        A: 'Gender-neutral language that is inclusive',
        B: 'Traditional language like "ladies and gentlemen"',
        C: 'Whatever language feels most natural to you'
      }
    },
    {
      question_text: 'As an extroverted person at this event, what should you do?',
      correct_answer: 'B',
      explanation: 'We ask extroverted people to tone down and give space for others to participate. Be comfortable in silence and allow introverts to contribute.',
      options: {
        A: 'Dominate conversations and help introverts by talking for them',
        B: 'Tone down and give space for others to contribute',
        C: 'Talk as much as you want because that\'s your personality'
      }
    },
    {
      question_text: 'Should you share or ask for personal contact information during the event?',
      correct_answer: 'B',
      explanation: 'Do not share or ask for personal contact information. The organizers will facilitate follow-ups if mutual interest emerges.',
      options: {
        A: 'Yes, exchange contact info with anyone you\'re interested in',
        B: 'No, the organizers will facilitate follow-ups after the event',
        C: 'Only if you\'re certain there\'s mutual interest'
      }
    },
    {
      question_text: 'What should you do if you feel uncomfortable or witness inappropriate behavior?',
      correct_answer: 'B',
      explanation: 'Inform the Organizers immediately. We are committed to maintaining a positive atmosphere. Instances of misconduct may result in immediate removal.',
      options: {
        A: 'Give the person a warning first before telling organizers',
        B: 'Inform the Organizers immediately',
        C: 'Ignore it if it\'s not directly affecting you'
      }
    }
  ]
};

