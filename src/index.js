export default {
  async fetch(request, env, ctx) {
    // Only intercept POST requests to /v1/chat/completions
    const url = new URL(request.url);
    if (request.method !== "POST" || !url.pathname.endsWith("/v1/chat/completions")) {
      return new Response("Not Found", { status: 404 });
    }

    try {
      const body = await request.clone().json();
      
      // Forward the request untouched if it lacks a valid messages array
      if (!body.messages || !Array.isArray(body.messages)) {
         return fetch(request);
      }

      const messages = body.messages;
      
      // RULE 1: Strip images from all past messages to save tokens
      for (let i = 0; i < messages.length - 1; i++) {
        if (Array.isArray(messages[i].content)) {
          messages[i].content = messages[i].content
            .filter(part => part.type === "text")
            .map(part => part.text)
            .join("\n");
        }
      }

      // RULE 2 & 3: Process the very last message for a new image
      const lastMsg = messages[messages.length - 1];
      let hasImage = false;
      let imageUrl = null;
      let promptText = "";

      if (Array.isArray(lastMsg.content)) {
        for (const part of lastMsg.content) {
          if (part.type === "image_url") {
            hasImage = true;
            imageUrl = part.image_url.url;
          } else if (part.type === "text") {
            promptText += part.text + "\n";
          }
        }
      } else if (typeof lastMsg.content === "string") {
        promptText = lastMsg.content;
      }

      const headers = new Headers(request.headers);
      headers.delete("Host"); // Let fetch assign the correct OpenRouter host

      if (hasImage && imageUrl) {
        // Call the cheap vision model
        const visionBody = {
          model: "google/gemini-flash-latest",
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: "Provide a detailed description of this image and OCR absolutely all text visible in the image. Format clearly." },
                { type: "image_url", image_url: { url: imageUrl } }
              ]
            }
          ],
          stream: false // Require full response before proceeding
        };

        const visionRes = await fetch("https://openrouter.ai/api/v1/chat/completions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Authorization": headers.get("Authorization"), // Reuses your TypingMind API key
            "HTTP-Referer": headers.get("HTTP-Referer") || "https://github.com",
            "X-Title": headers.get("X-Title") || "TypingMind Vision Proxy"
          },
          body: JSON.stringify(visionBody)
        });

        if (visionRes.ok) {
          const visionData = await visionRes.json();
          const extractedText = visionData.choices[0]?.message?.content || "[Failed to extract text]";
          
          // Replace last message with pure text block
          lastMsg.content = `[User Prompt]:\n${promptText}\n\n[Injected Image Description & OCR]:\n${extractedText}`;
        } else {
          lastMsg.content = promptText + "\n[System Note: Vision API extraction failed.]";
        }
      } else {
         // No image found, ensure pure text format
         lastMsg.content = promptText;
      }

      // RULE 4: Forward the modified, pure-text payload to OpenRouter
      const modifiedRequest = new Request("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        headers: headers,
        body: JSON.stringify(body)
      });

      return fetch(modifiedRequest);

    } catch (e) {
      // Degrade gracefully on parsing error
      return fetch(request);
    }
  }
};
