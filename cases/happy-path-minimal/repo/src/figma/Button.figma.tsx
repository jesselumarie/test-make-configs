import { figma } from "@figma/code-connect";
import { Button } from "ui/Button";

figma.connect(Button, "<FIGMA_BUTTON>", {
  props: {
    label: figma.string("Label")
  },
  example: ({ label }) => <Button>{label}</Button>
});

