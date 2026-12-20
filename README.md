# Saathi

    saathi/
      server.js        backend (Node 18+, no dependencies)
      public/index.html  frontend
      package.json

## Run
    export GEMINI_API_KEY=your_key   # free key: aistudio.google.com/apikey
    npm start                        # http://localhost:3000

Without a key the app still opens; browser mic and device voices work, but scan/chat/translate are off.
Mic access needs https or localhost when you deploy.
