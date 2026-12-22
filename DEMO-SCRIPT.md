# Demo video script: Call Before You Send

Rules: public YouTube, under 3 minutes, live call working in the first
10 to 15 seconds. Target length 2 minutes 30 seconds. Emmanuel approves
the final cut before publishing.

## Thumbnail text options

Pick one, 2 to 4 words, huge type:

1. SCAM? CALL FIRST
2. BEFORE YOU SEND
3. LIKELY SCAM
4. STOP. CHECK. SEND.

Visual: a phone handset or keypad, one red flag, flat vibrant ground.
No small text. The phone number can appear in the video, not the
thumbnail.

## Screen capture list

1. Phone dialer showing the Twilio number being dialed, call timer
   running, speaker on so the agent voice is audible.
2. Terminal or browser showing GET /health returning ok, one second only.
3. The GitHub repo page with the MIT licence visible at the top.
4. A simple architecture slide: Caller, Twilio Conversation Relay,
   Node.js engine, verdict. Build it from the README diagram.
5. Test output, 16 passing, one second.
6. End card: number to dial, repo link, Track 1.

Record the call audio clean. If room audio is poor, record the phone on
speaker close to the microphone and keep narration separate.

## Script with timings

### 0:00 to 0:15, live call first, no intro slide

On screen: dialing the number, call connects.

Agent voice, real call audio: "Hello, this is Call Before You Send. I am
not your bank, and I will never ask for account numbers, passwords or
codes. Please tell me what happened, in your own words. Take your time.
I am listening, and I will not decide anything until you finish."

Caption: A real phone call. No app.

### 0:15 to 0:55, scam script

Emmanuel, as caller, exact lines:

"A man called me saying he is from my bank. He said my account is being
attacked and I must move my money to a safe account right now. He told me
not to hang up and not to tell anyone."

The agent reflects your story back and asks if there is more. Say
"that is all", then answer the follow-ups as they come. Expected answers, adapt to the
actual questions asked:

- Urgency or secrecy: "Yes. He said do it now and keep it secret."
- Payment method: "Bank transfer to the safe account he gave me."
- Stay on the phone: "Yes, he is still on the other line."
- Verified independently: "No, I have not called my bank myself."

Agent gives the likely-scam verdict with reasons. Let it play. Do not
talk over it.

Caption while verdict plays: Likely scam, with the reasons named.

### 0:55 to 1:15, Pidgin recap

Emmanuel: "Pidgin" (or press 0).

Let the Pidgin recap play in full.

Caption: The same verdict in Pidgin, because safety advice must land in
the language you think in.

### 1:15 to 1:50, safe script, second call

On screen: dial again, timer running. Cut the greeting to save time.

Emmanuel, exact line:

"My sister asked me to send her money for our mother's birthday gift.
She called from her normal number, there is no rush, and I already spoke
to her on video call to confirm."

Answer follow-ups plainly: no urgency, no secrecy, normal bank transfer,
verified yes.

Agent gives probably fine. Let the verdict line play.

Caption: Normal requests pass. It does not cry scam at family.

### 1:50 to 2:20, how it works, narration over captures

Narration, exact lines:

"Under the hood, Twilio Conversation Relay handles the speech. My
Node.js server exchanges text with Twilio over a websocket and runs a
rule-based engine that scores twenty-one scam red flags: urgency,
secrecy, gift cards, safe-account moves, stay-on-the-phone pressure."

"There is no paid language model in the loop, on purpose. Every verdict
can be audited line by line, and sixteen automated tests cover full
simulated calls."

On screen in order: architecture slide, repo with licence, test output,
health check.

### 2:20 to 2:35, close

Narration: "Scams win in the minutes before you send. Call Before You
Send gives those minutes back. Dial the number and try it yourself."

End card: [TWILIO NUMBER], github.com/eniwritess-stack/call-before-you-send

## Production notes

- Show the live call in the first 15 seconds. No logo intro.
- Cut dead air between questions, but never fake the call. Keep the call
  timer visible so judges can see it is real.
- Captions on everything spoken, including the agent.
- Say the number out loud once at the end and show it on the end card.
- Upload public, title: Call Before You Send, a Twilio voice agent that
  checks money requests for scams. Description: number, repo, Track 1,
  one line on how it works.
- Emmanuel approves the cut, title, and description before publishing.
