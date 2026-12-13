# Pre-Crawl Playwright Actions Guide

This feature allows you to define a sequence of Playwright actions to be executed before the main crawl begins.

## How to Use
1. On the crawler homepage, check **"Show Pre-Crawl Actions (Login/Cookies)"**.
2. Optonally, check **"Show Browser"** (works on localhost) to watch the actions execute.
3. Enter a JSON array of action objects.
4. Click "Start Crawl".

## Action Types

### 1. navigate
Go to a specific URL.
```json
{
  "type": "navigate",
  "url": "https://example.com/login"
}
```

### 2. fill
Type text into an input field.
```json
{
  "type": "fill",
  "selector": "#username",
  "value": "myuser"
}
```

### 3. click
Click a button or link. You can use `selector`, `role`, or `text`. Optionally use `nth` to select a specific match.
```json
{
  "type": "click",
  "selector": "button[type=submit]",
  "nth": 0,
  "delay": 100
}
```

### 4. wait
Pause execution for a specific duration (milliseconds).
```json
{
  "type": "wait",
  "timeout": 5000
}
```

### 5. waitSelector
Wait for an element to appear in the DOM.
```json
{
  "type": "waitSelector",
  "selector": ".dashboard-loaded"
}
```

### 6. waitNavigation
Wait for a page navigation event to faster.
```json
{
  "type": "waitNavigation",
  "timeout": 10000
}
```

### 7. scroll
Scroll the window to a specific X, Y position.
```json
{
  "type": "scroll",
  "x": 0,
  "y": 500
}
```

### 8. waitForRole
Wait for an element by its ARIA role.
```json
{
  "type": "waitForRole",
  "role": "button",
  "options": { "name": "Submit" },
  "timeout": 5000
}
```

### 9. getByText
Click an element containing specific text.
```json
{
  "type": "getByText",
  "text": "Accept All Cookies"
}
```

### 10. setViewportSize
Set the browser viewport size.
```json
{
  "type": "setViewportSize",
  "width": 1920,
  "height": 1080
}
```

### 11. Other Actions
Standard Playwright actions.

#### Check / Uncheck
```json
{ "type": "check", "selector": "#remember-me" }
```
```json
{ "type": "uncheck", "selector": "#subscribe" }
```

#### Select Option
```json
{ "type": "selectOption", "selector": "#country", "value": "US" }
```

#### Hover
```json
{ "type": "hover", "selector": ".dropdown-trigger" }
```

#### Focus
```json
{ "type": "focus", "selector": "#search-input" }
```

#### Press Key
```json
{ "type": "press", "selector": "body", "key": "Enter" }
```

## Example: Login Flow
```json
[
  {
    "type": "navigate",
    "url": "https://example.com/login"
  },
  {
    "type": "fill",
    "selector": "input[name='email']",
    "value": "user@test.com"
  },
  {
    "type": "fill",
    "selector": "input[name='password']",
    "value": "password123"
  },
  {
    "type": "click",
    "selector": "button.login-btn"
  },
  {
    "type": "waitNavigation"
  }
]
```
